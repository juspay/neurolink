/**
 * Redis Conversation Memory Manager for NeuroLink
 * Redis-based implementation of conversation storage with same interface as ConversationMemoryManager
 */

import { context, SpanKind, SpanStatusCode } from "@opentelemetry/api";
import { tracers } from "../telemetry/tracers.js";
import { randomUUID } from "crypto";
import { MESSAGES_PER_TURN } from "../config/conversationMemory.js";
import { generateToolOutputPreview } from "../context/toolOutputLimits.js";
import { NEUROLINK_ARTIFACT_ID_KEY } from "../mcp/mcpOutputNormalizer.js";
import { SummarizationEngine } from "../context/summarizationEngine.js";
import { NeuroLink } from "../neurolink.js";
import type {
  ChatMessage,
  ChatMessageMetadata,
  ToolResultData,
  ConversationMemoryConfig,
  ConversationErasureResult,
  ConversationErasureWriteContext,
  ConversationErasureWriterStatus,
  ConversationMemoryStats,
  RedisConversationObject,
  RedisStorageConfig,
  SessionListItem,
  SessionMemory,
  SessionMetadata,
  StoreConversationTurnOptions,
  AgenticLoopReportMetadata,
  ConversationTitleGeneratedEvent,
  IConversationMemoryManager,
  NeuroLinkEvents,
  PendingToolExecution,
  TypedEventEmitter,
} from "../types/index.js";
import {
  ConversationMemoryError,
  ConversationSessionErasedError,
  ConversationWriterEpochError,
} from "../types/index.js";
import { withTimeout } from "../utils/errorHandling.js";

import {
  buildContextFromPointer,
  getEffectiveTokenThreshold,
} from "../utils/conversationMemory.js";
import { logger } from "../utils/logger.js";
import {
  conversationErasureWriterStatus,
  eraseSessionPermanently as erasePermanently,
  fencedSessionIndexWrite,
  fencedSessionMetadataWrite,
  fencedSessionPersist,
  prepareConversationWriteContext,
} from "./conversationErasureFence.js";
import {
  assistantTurnIdentity,
  isTurnAlreadyStored,
  turnMessageFields,
  userTurnIdentity,
} from "../utils/conversationTurnIdentity.js";
import { extractIsErrorText } from "../utils/toolResultStatus.js";
import {
  createRedisClient,
  deserializeConversation,
  encodeStoredMessages,
  MESSAGES_KEY_SUFFIX,
  isSessionMessagesKey,
  parseStoredMessages,
  serializeConversationMetadata,
  usesSplitMessageStorage,
  getNormalizedConfig,
  getPooledRedisClient,
  getSessionKey,
  getUserSessionsKey,
  releasePooledRedisClient,
  scanKeys,
  serializeConversation,
} from "../utils/redis.js";
import { getDefaultGeminiModel } from "../providers/rules/fallbackModel.js";
import { ownedPrefix } from "../utils/ownedString.js";

const redisTracer = tracers.redis;
const REDIS_TIMEOUT_MS = 5000;

/** A fence refusal must reach the caller; a swallowed one reads as a stored write. */
const isErasureFenceRefusal = (error: unknown): boolean =>
  error instanceof ConversationSessionErasedError ||
  error instanceof ConversationWriterEpochError;

/**
 * Redis-based implementation of the ConversationMemoryManager
 * Uses the same interface but stores data in Redis
 */

export class RedisConversationMemoryManager implements IConversationMemoryManager {
  public config: ConversationMemoryConfig;
  private isInitialized: boolean = false;
  private summarizationEngine: SummarizationEngine = new SummarizationEngine();
  private redisConfig: Required<RedisStorageConfig>;
  private redisClient: Awaited<ReturnType<typeof createRedisClient>> | null =
    null;
  /**
   * Resolved once per initialization, before any write is admitted. Every
   * write reads it up front so an in-flight write keeps the epoch it started
   * under.
   */
  private erasureWriteContext: ConversationErasureWriteContext | undefined;

  /**
   * Receives `conversation:titleGenerated` once a new conversation's title is
   * stored. Optional because the manager can be constructed standalone.
   */
  private readonly eventEmitter?: TypedEventEmitter<NeuroLinkEvents>;

  /**
   * Temporary storage for tool execution data to prevent race conditions
   * Key format: "${sessionId}:${userId}"
   */
  private pendingToolExecutions: Map<string, PendingToolExecution> = new Map();

  /**
   * Track sessions currently generating titles to prevent race conditions
   * Key format: "${sessionId}:${userId}"
   */
  private titleGenerationInProgress: Set<string> = new Set();

  /**
   * Track sessions currently being summarized to prevent race conditions
   * Key format: "${sessionId}:${userId}"
   */
  private summarizationInProgress: Set<string> = new Set();

  constructor(
    config: ConversationMemoryConfig,
    redisConfig: RedisStorageConfig = {},
    eventEmitter?: TypedEventEmitter<NeuroLinkEvents>,
  ) {
    this.config = config;
    this.redisConfig = getNormalizedConfig(redisConfig);
    this.eventEmitter = eventEmitter;
  }

  /**
   * Initialize the memory manager with Redis connection
   */
  async initialize(): Promise<void> {
    if (this.isInitialized) {
      logger.debug(
        "[RedisConversationMemoryManager] Already initialized, skipping",
      );
      return;
    }

    this.erasureWriteContext = undefined;

    await redisTracer.startActiveSpan(
      "memory.initialize",
      {
        kind: SpanKind.CLIENT,
        attributes: {
          "redis.host": this.redisConfig.host,
          "redis.port": this.redisConfig.port,
          "redis.key_prefix": this.redisConfig.keyPrefix,
        },
      },
      async (span) => {
        try {
          logger.debug(
            "[RedisConversationMemoryManager] Initializing with config",
            {
              host: this.redisConfig.host,
              port: this.redisConfig.port,
              keyPrefix: this.redisConfig.keyPrefix,
              ttl: this.redisConfig.ttl,
            },
          );

          this.redisClient = await getPooledRedisClient(this.redisConfig);
          this.erasureWriteContext = await prepareConversationWriteContext(
            this.redisClient,
            this.redisConfig,
            this.config.erasureWriteProtocol === "conversation-erasure-v1",
          );
          this.isInitialized = true;

          logger.info("RedisConversationMemoryManager initialized", {
            storage: "redis",
            host: this.redisConfig.host,
            port: this.redisConfig.port,
            maxSessions: this.config.maxSessions,
            maxTurnsPerSession: this.config.maxTurnsPerSession,
          });

          logger.debug(
            "[RedisConversationMemoryManager] Redis client created successfully",
            {
              clientType: this.redisClient?.constructor?.name || "unknown",
              isConnected: !!this.redisClient,
            },
          );
        } catch (error) {
          if (this.redisClient && !this.isInitialized) {
            this.redisClient = null;
            try {
              await releasePooledRedisClient(this.redisConfig);
            } catch {
              // The initialization error below stays authoritative.
            }
          }
          span.setStatus({
            code: SpanStatusCode.ERROR,
            message: error instanceof Error ? error.message : String(error),
          });
          span.recordException(
            error instanceof Error ? error : new Error(String(error)),
          );
          logger.error(
            "[RedisConversationMemoryManager] Failed to initialize",
            {
              error: error instanceof Error ? error.message : String(error),
              stack: error instanceof Error ? error.stack : undefined,
              config: {
                host: this.redisConfig.host,
                port: this.redisConfig.port,
              },
            },
          );

          // A strict writer the server cannot admit (cluster, an evicting
          // policy, no readable epoch) is a typed refusal callers can match;
          // wrapping it as a generic CONFIG_ERROR would hide which it was.
          if (error instanceof ConversationWriterEpochError) {
            throw error;
          }

          throw new ConversationMemoryError(
            "Failed to initialize Redis conversation memory",
            "CONFIG_ERROR",
            {
              error: error instanceof Error ? error.message : String(error),
            },
          );
        } finally {
          span.end();
        }
      },
    );
  }

  /** Whether this memory manager can persist data (Redis connected and initialized) */
  public get canPersist(): boolean {
    return (
      this.isInitialized && this.redisClient !== null && this.redisClient.isOpen
    );
  }

  /** Whether Redis client is configured and connected */
  public get isRedisConfigured(): boolean {
    return this.redisClient !== null && this.redisClient.isOpen;
  }

  /** Get health status for monitoring */
  public getHealthStatus(): {
    initialized: boolean;
    connected: boolean;
    host: string;
    keyPrefix: string;
  } {
    return {
      initialized: this.isInitialized,
      connected: this.redisClient?.isOpen ?? false,
      host: this.redisConfig.host,
      keyPrefix: this.redisConfig.keyPrefix,
    };
  }

  /**
   * Get session by ID, reconstructing a SessionMemory from Redis storage.
   */
  public async getSession(
    sessionId: string,
    userId?: string,
    requestId?: string,
  ): Promise<SessionMemory | undefined> {
    await this.ensureInitialized();
    if (!this.redisClient) {
      return undefined;
    }
    const redisClient = this.redisClient;

    return redisTracer.startActiveSpan(
      "memory.getSession",
      { kind: SpanKind.CLIENT, attributes: { "session.id": sessionId } },
      async (span) => {
        if (userId) {
          span.setAttribute("user.id", userId);
        }
        try {
          const redisKey = getSessionKey(this.redisConfig, sessionId, userId);
          const conversationData = await withTimeout(
            redisClient.get(redisKey),
            REDIS_TIMEOUT_MS,
          );
          const conversation = await this.hydrateMessages(
            deserializeConversation(conversationData || null),
            redisKey,
          );
          if (!conversation) {
            span.setAttribute("session.found", false);
            return undefined;
          }

          span.setAttribute("session.found", true);

          // Log session load metadata for observability
          const blobSizeBytes = conversationData
            ? Buffer.byteLength(conversationData, "utf8")
            : 0;
          const messageCount = conversation.messages.length;
          const hasSummary = !!conversation.summarizedUpToMessageId;
          const pointerIndex = hasSummary
            ? conversation.messages.findIndex(
                (msg) => msg.id === conversation.summarizedUpToMessageId,
              )
            : -1;
          const recentMessageCount =
            hasSummary && pointerIndex !== -1
              ? messageCount - pointerIndex - 1
              : messageCount;

          span.setAttribute("message.count", messageCount);
          span.setAttribute("blob.size_bytes", blobSizeBytes);

          logger.info("[ConversationMemory] Session loaded", {
            requestId,
            sessionId,
            blobSizeBytes,
            messageCount,
            hasSummary,
            recentMessageCount,
          });

          if (blobSizeBytes > 512 * 1024) {
            logger.warn("[ConversationMemory] Large session blob", {
              requestId,
              sessionId,
              blobSizeBytes,
              messageCount,
            });
          }

          return {
            sessionId: conversation.sessionId,
            userId: conversation.userId,
            messages: conversation.messages,
            summarizedUpToMessageId: conversation.summarizedUpToMessageId,
            summarizedMessage: conversation.summarizedMessage,
            tokenThreshold: conversation.tokenThreshold,
            lastTokenCount: conversation.lastTokenCount,
            lastCountedAt: conversation.lastCountedAt,
            lastApiTokenCount: conversation.lastApiTokenCount,
            createdAt: new Date(conversation.createdAt).getTime(),
            lastActivity: new Date(conversation.updatedAt).getTime(),
          };
        } catch (error) {
          span.setStatus({
            code: SpanStatusCode.ERROR,
            message: error instanceof Error ? error.message : String(error),
          });
          span.recordException(
            error instanceof Error ? error : new Error(String(error)),
          );
          logger.error(
            "[RedisConversationMemoryManager] Failed to get session",
            {
              sessionId,
              userId,
              error: error instanceof Error ? error.message : String(error),
            },
          );
          return undefined;
        } finally {
          span.end();
        }
      },
    );
  }

  /**
   * Get raw session data without any filtering or transformation.
   * Used by the memory retrieval tool and internal APIs that need
   * access to full message data including unmodified tool outputs.
   */
  async getSessionRaw(
    sessionId: string,
    userId?: string,
  ): Promise<RedisConversationObject | null> {
    try {
      await this.ensureInitialized();
      if (!this.redisClient) {
        return null;
      }
      const redisKey = getSessionKey(this.redisConfig, sessionId, userId);
      const conversationData = await this.redisClient.get(redisKey);
      return this.hydrateMessages(
        deserializeConversation(conversationData || null),
        redisKey,
      );
    } catch (error) {
      logger.error(
        "[RedisConversationMemoryManager] Failed to get raw session",
        {
          sessionId,
          userId,
          error: error instanceof Error ? error.message : String(error),
        },
      );
      return null;
    }
  }

  /**
   * Get all sessions for a specific user
   */
  public async getUserSessions(userId: string): Promise<string[]> {
    // Ensure initialization
    await this.ensureInitialized();

    if (!this.redisClient) {
      logger.warn(
        "[RedisConversationMemoryManager] Redis client not available",
        { userId },
      );
      return [];
    }

    try {
      const userSessionsKey = getUserSessionsKey(this.redisConfig, userId);
      const sessions = await this.redisClient.sMembers(userSessionsKey);
      return Array.from(sessions).map(String);
    } catch (error) {
      logger.error(
        "[RedisConversationMemoryManager] Failed to get user sessions",
        {
          userId,
          error: error instanceof Error ? error.message : String(error),
        },
      );
      return [];
    }
  }

  /**
   * Add a session to user's session set (private method)
   */
  private async addUserSession(
    userId: string,
    sessionId: string,
    writeContext: ConversationErasureWriteContext | undefined = this
      .erasureWriteContext,
  ): Promise<void> {
    if (!this.redisClient || !userId) {
      return;
    }

    try {
      await fencedSessionIndexWrite(
        this.redisClient,
        this.redisConfig,
        sessionId,
        userId,
        writeContext,
      );
    } catch (error) {
      if (isErasureFenceRefusal(error)) {
        throw error;
      }
      logger.error(
        "[RedisConversationMemoryManager] Failed to add session to user set",
        {
          userId,
          sessionId,
          error: error instanceof Error ? error.message : String(error),
        },
      );
    }
  }

  /**
   * Remove a session from user's session set (private method)
   */
  private async removeUserSession(
    userId: string,
    sessionId: string,
  ): Promise<boolean> {
    if (!this.redisClient || !userId) {
      return false;
    }

    try {
      const userSessionsKey = getUserSessionsKey(this.redisConfig, userId);

      const result = await this.redisClient.sRem(userSessionsKey, sessionId);

      return Number(result) > 0;
    } catch (error) {
      logger.error(
        "[RedisConversationMemoryManager] Failed to remove session from user set",
        {
          userId,
          sessionId,
          error: error instanceof Error ? error.message : String(error),
        },
      );
      return false;
    }
  }

  /**
   * Generate current timestamp in ISO format
   */
  private generateTimestamp(): string {
    return new Date().toISOString();
  }

  /**
   * Store tool execution data for a session (temporarily to avoid race conditions)
   */
  async storeToolExecution(
    sessionId: string,
    userId: string | undefined,
    toolCalls: Array<{
      toolCallId?: string;
      toolName?: string;
      args?: Record<string, unknown>;
      [key: string]: unknown;
    }>,
    toolResults: Array<{
      toolCallId?: string;
      output?: unknown;
      result?: unknown;
      error?: string;
      [key: string]: unknown;
    }>,
    currentTime?: Date,
  ): Promise<void> {
    logger.debug(
      "[RedisConversationMemoryManager] Storing tool execution temporarily",
      {
        sessionId,
        userId,
        toolCallsCount: toolCalls?.length || 0,
        toolResultsCount: toolResults?.length || 0,
      },
    );

    try {
      const normalizedUserId = userId || "randomUser";
      const pendingKey = `${sessionId}:${normalizedUserId}`;

      // Store tool execution data temporarily to prevent race conditions
      const pendingData: PendingToolExecution = {
        toolCalls: (toolCalls || []).map((call) => ({
          ...call,
          timestamp: currentTime,
        })),
        toolResults: (toolResults || []).map((result) => ({
          ...result,
          timestamp: currentTime,
        })),
        timestamp: Date.now(),
      };

      // Check if there's existing pending data and merge
      const existingData = this.pendingToolExecutions.get(pendingKey);
      if (existingData) {
        logger.debug(
          "[RedisConversationMemoryManager] Merging with existing pending tool data",
          {
            sessionId,
            existingToolCalls: existingData.toolCalls.length,
            existingToolResults: existingData.toolResults.length,
            newToolCalls: toolCalls?.length || 0,
            newToolResults: toolResults?.length || 0,
          },
        );

        // Merge tool calls and results
        pendingData.toolCalls = [
          ...existingData.toolCalls,
          ...pendingData.toolCalls,
        ];
        pendingData.toolResults = [
          ...existingData.toolResults,
          ...pendingData.toolResults,
        ];
      }

      this.pendingToolExecutions.set(pendingKey, pendingData);

      logger.debug(
        "[RedisConversationMemoryManager] Tool execution stored temporarily",
        {
          sessionId,
          userId: normalizedUserId,
          pendingKey,
          totalToolCalls: pendingData.toolCalls.length,
          totalToolResults: pendingData.toolResults.length,
        },
      );

      // Clean up stale pending data (older than 5 minutes)
      this.cleanupStalePendingData();
    } catch (error) {
      logger.error(
        "[RedisConversationMemoryManager] Failed to store tool execution temporarily",
        {
          sessionId,
          error: error instanceof Error ? error.message : String(error),
        },
      );
      // Don't throw - tool storage failures shouldn't break generation
    }
  }

  /**
   * Store a conversation turn for a session
   */
  async storeConversationTurn(
    options: StoreConversationTurnOptions,
  ): Promise<void> {
    logger.debug("[RedisConversationMemoryManager] Storing conversation turn", {
      sessionId: options.sessionId,
      userId: options.userId,
    });

    await this.ensureInitialized();
    const writeContext = this.erasureWriteContext;

    // NLK-GAP-012: Add span for storeTurn CRUD operation
    return redisTracer.startActiveSpan(
      "memory.storeTurn",
      {
        kind: SpanKind.CLIENT,
        attributes: {
          "session.id": options.sessionId,
          ...(options.userId && { "user.id": options.userId }),
        },
      },
      async (span) => {
        try {
          if (!this.redisClient) {
            throw new Error("Redis client not initialized");
          }

          const redisKey = getSessionKey(
            this.redisConfig,
            options.sessionId,
            options.userId,
          );
          const conversationData = await this.redisClient.get(redisKey);
          let conversation = await this.hydrateMessages(
            deserializeConversation(conversationData),
            redisKey,
          );
          if (
            isTurnAlreadyStored(conversation?.messages ?? [], options.turnId)
          ) {
            return;
          }
          // Split-storage bookkeeping: whether this session already keeps its
          // messages in the companion LIST, and how many it held before this
          // turn — so only the new ones are appended rather than rewriting the
          // whole conversation on every turn.
          const wasSplitStorage = usesSplitMessageStorage(conversation);
          const messageCountBeforeTurn = conversation?.messages.length ?? 0;

          const currentTime = new Date().toISOString();
          const normalizedUserId = options.userId || "randomUser";

          if (!conversation) {
            this.scheduleTitleGeneration(
              options,
              normalizedUserId,
              writeContext,
            );

            conversation = {
              id: randomUUID(),
              title: "New Conversation", // Temporary title until generated
              sessionId: options.sessionId,
              userId: normalizedUserId,
              createdAt: options.startTimeStamp?.toISOString() || currentTime,
              updatedAt: options.startTimeStamp?.toISOString() || currentTime,
              messages: [],
            };
          } else {
            conversation.updatedAt = currentTime;
          }

          const tokenThreshold = options.providerDetails
            ? getEffectiveTokenThreshold(
                options.providerDetails.provider,
                options.providerDetails.model,
                this.config.tokenThreshold,
                conversation.tokenThreshold,
              )
            : this.config.tokenThreshold || 50000;

          const userMsg: ChatMessage = {
            ...turnMessageFields(userTurnIdentity(options)),
            timestamp:
              options.startTimeStamp?.toISOString() || this.generateTimestamp(),
            role: "user",
            content: options.userMessage,
          };
          conversation.messages.push(userMsg);

          await this.flushPendingToolData(
            conversation,
            options.sessionId,
            normalizedUserId,
          );

          // Pinned skill activations ride between ask and answer, mirroring
          // the actual order (ask → skill loaded → answer). Stored verbatim —
          // skill instructions are never truncated.
          if (options.skillMessages && options.skillMessages.length > 0) {
            conversation.messages.push(...options.skillMessages);
          }

          const assistantMsg: ChatMessage = {
            ...turnMessageFields(
              assistantTurnIdentity(options, options.thoughtSignature),
            ),
            timestamp: this.generateTimestamp(),
            role: "assistant",
            content: options.aiResponse,
            events: options.events || undefined,
          };
          conversation.messages.push(assistantMsg);

          // Store API-reported token counts if available
          if (options.tokenUsage) {
            conversation.lastApiTokenCount = options.tokenUsage;
          }

          logger.info("[RedisConversationMemoryManager] Added new messages", {
            sessionId: conversation.sessionId,
            userId: conversation.userId,
          });

          // Use per-request enableSummarization with higher priority than instance config
          const shouldSummarize =
            options.enableSummarization !== undefined
              ? options.enableSummarization
              : this.config.enableSummarization;

          // Append-only: push just this turn's messages and persist a SMALL
          // metadata blob. A session not yet using split storage (new, or a
          // legacy blob) is converted once here, then every later turn appends.
          await this.persistConversation(
            conversation,
            options.sessionId,
            options.userId,
            wasSplitStorage ? messageCountBeforeTurn : undefined,
            writeContext,
          );

          // Scheduled AFTER the write, never before it. On the single turn that
          // converts a legacy session, `checkAndSummarize` re-reads the blob and
          // writes it back; observing the pre-conversion blob would make it
          // re-serialize the record WITHOUT the split marker, so a later SET
          // would strip the marker while the companion LIST already held the
          // messages — the next read would then serve the stale inline copy.
          if (shouldSummarize) {
            this.scheduleSummarization(
              conversation,
              tokenThreshold,
              options,
              writeContext,
            );
          }

          this.logTurnStored(conversation, options);

          if (options.userId) {
            await this.addUserSession(
              options.userId,
              options.sessionId,
              writeContext,
            );
          }

          span.setAttribute("message.count", conversation.messages.length);
          span.setStatus({ code: SpanStatusCode.OK });
          logger.debug(
            "[RedisConversationMemoryManager] Successfully stored conversation turn",
            {
              sessionId: options.sessionId,
              totalMessages: conversation.messages.length,
              title: conversation.title,
            },
          );
        } catch (error) {
          span.setStatus({
            code: SpanStatusCode.ERROR,
            message: error instanceof Error ? error.message : String(error),
          });
          span.recordException(
            error instanceof Error ? error : new Error(String(error)),
          );
          throw new ConversationMemoryError(
            `Failed to store conversation turn in Redis for session ${options.sessionId}`,
            "STORAGE_ERROR",
            {
              sessionId: options.sessionId,
              error: error instanceof Error ? error.message : String(error),
            },
          );
        } finally {
          span.end();
        }
      },
    );
  }

  /**
   * Generate a title for a new session in the background and write it back.
   */
  private scheduleTitleGeneration(
    options: StoreConversationTurnOptions,
    normalizedUserId: string,
    writeContext: ConversationErasureWriteContext | undefined,
  ): void {
    const titleGenerationKey = `${options.sessionId}:${normalizedUserId}`;

    const generateTitleWithContext = context.bind(
      context.active(),
      async () => {
        if (this.titleGenerationInProgress.has(titleGenerationKey)) {
          return;
        }
        this.titleGenerationInProgress.add(titleGenerationKey);

        try {
          const title = await this.generateConversationTitle(
            options.userMessage,
          );

          const updatedRedisKey = getSessionKey(
            this.redisConfig,
            options.sessionId,
            options.userId || undefined,
          );
          const updatedConversationData =
            await this.redisClient?.get(updatedRedisKey);
          const updatedConversation = deserializeConversation(
            updatedConversationData || null,
          );

          if (updatedConversation) {
            updatedConversation.title = title;
            updatedConversation.updatedAt = new Date().toISOString();

            const serializedData = serializeConversation(updatedConversation);
            if (this.redisClient) {
              await fencedSessionMetadataWrite(
                this.redisClient,
                this.redisConfig,
                options.sessionId,
                options.userId || undefined,
                serializedData,
                writeContext,
              );
              this.emitTitleGenerated({
                sessionId: options.sessionId,
                userId: normalizedUserId,
                title,
                timestamp: Date.now(),
              });
            }
          }
        } catch (titleError) {
          logger.warn(
            "[RedisConversationMemoryManager] Failed to generate conversation title in background",
            {
              sessionId: options.sessionId,
              userId: normalizedUserId,
              error:
                titleError instanceof Error
                  ? titleError.message
                  : String(titleError),
            },
          );
        } finally {
          this.titleGenerationInProgress.delete(titleGenerationKey);
        }
      },
    );
    setImmediate(generateTitleWithContext);
  }

  /**
   * Summarize in the background when the session is not already being
   * summarized.
   */
  private scheduleSummarization(
    conversation: RedisConversationObject,
    tokenThreshold: number,
    options: StoreConversationTurnOptions,
    writeContext: ConversationErasureWriteContext | undefined,
  ): void {
    const normalizedUserId = options.userId || "randomUser";
    const summarizationKey = `${options.sessionId}:${normalizedUserId}`;

    // Only trigger summarization if not already in progress for this session
    if (!this.summarizationInProgress.has(summarizationKey)) {
      const summarizeWithContext = context.bind(context.active(), async () => {
        try {
          await this.checkAndSummarize(
            conversation,
            tokenThreshold,
            options.sessionId,
            options.userId,
            options.requestId,
            writeContext,
          );
        } catch (error) {
          logger.error("Background summarization failed", {
            sessionId: conversation.sessionId,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      });
      setImmediate(summarizeWithContext);
    } else {
      logger.debug(
        "[RedisConversationMemoryManager] Summarization already in progress, skipping",
        {
          sessionId: options.sessionId,
          userId: normalizedUserId,
        },
      );
    }
  }

  /**
   * Log turn storage metadata for observability.
   */
  private logTurnStored(
    conversation: RedisConversationObject,
    options: StoreConversationTurnOptions,
  ): void {
    const blobSizeBytes = Buffer.byteLength(
      serializeConversationMetadata(conversation),
      "utf8",
    );
    logger.info("[ConversationMemory] Turn stored", {
      requestId: options.requestId,
      sessionId: options.sessionId,
      blobSizeBytes,
      totalMessages: conversation.messages.length,
      userMsgChars: options.userMessage.length,
      assistantMsgChars: options.aiResponse.length,
    });

    if (blobSizeBytes > 512 * 1024) {
      logger.warn("[ConversationMemory] Large session blob", {
        requestId: options.requestId,
        sessionId: options.sessionId,
        blobSizeBytes,
        messageCount: conversation.messages.length,
      });
    }
  }

  /**
   * Check if summarization is needed based on token count
   */
  private async checkAndSummarize(
    conversation: RedisConversationObject,
    threshold: number,
    sessionId: string,
    userId?: string,
    requestId?: string,
    writeContext: ConversationErasureWriteContext | undefined = this
      .erasureWriteContext,
  ): Promise<void> {
    const normalizedUserId = userId || "randomUser";
    const summarizationKey = `${sessionId}:${normalizedUserId}`;

    if (this.summarizationInProgress.has(summarizationKey)) {
      logger.debug(
        "[RedisConversationMemoryManager] Summarization already in progress, skipping",
        {
          sessionId,
          userId: normalizedUserId,
        },
      );
      return;
    }

    this.summarizationInProgress.add(summarizationKey);

    try {
      const session: SessionMemory = {
        sessionId: conversation.sessionId,
        userId: conversation.userId,
        messages: conversation.messages,
        summarizedUpToMessageId: conversation.summarizedUpToMessageId,
        summarizedMessage: conversation.summarizedMessage,
        tokenThreshold: conversation.tokenThreshold,
        lastTokenCount: conversation.lastTokenCount,
        lastCountedAt: conversation.lastCountedAt,
        createdAt: new Date(conversation.createdAt).getTime(),
        lastActivity: new Date(conversation.updatedAt).getTime(),
      };

      const summarized = await this.summarizationEngine.checkAndSummarize(
        session,
        threshold,
        this.config,
        "[RedisConversationMemoryManager]",
        requestId,
      );

      conversation.lastTokenCount = session.lastTokenCount;
      conversation.lastCountedAt = session.lastCountedAt;

      if (summarized) {
        conversation.summarizedUpToMessageId = session.summarizedUpToMessageId;
        conversation.summarizedMessage = session.summarizedMessage;

        if (this.redisClient) {
          const redisKey = getSessionKey(this.redisConfig, sessionId, userId);

          // Re-read current state to avoid clobbering messages added during summarization
          const latestData = await this.redisClient.get(redisKey);
          if (latestData) {
            const latestConversation = deserializeConversation(latestData);
            if (latestConversation) {
              // Apply only summarization metadata onto the fresh state
              latestConversation.summarizedUpToMessageId =
                conversation.summarizedUpToMessageId;
              latestConversation.summarizedMessage =
                conversation.summarizedMessage;
              latestConversation.lastTokenCount = conversation.lastTokenCount;
              latestConversation.lastCountedAt = conversation.lastCountedAt;
              // Only summarization metadata changed, so the companion LIST is
              // left alone. Critical: this re-read was NOT hydrated, so for a
              // split session `messages` is empty — writing it with
              // serializeConversation would drop the marker and make the record
              // look like a legacy blob with zero messages (silent data loss).
              const freshSerialized = usesSplitMessageStorage(
                latestConversation,
              )
                ? serializeConversationMetadata(latestConversation)
                : serializeConversation(latestConversation);
              await fencedSessionMetadataWrite(
                this.redisClient,
                this.redisConfig,
                sessionId,
                userId,
                freshSerialized,
                writeContext,
              );
            }
          }
        }
      }
    } catch (error) {
      logger.error("Token counting or summarization failed", {
        sessionId: conversation.sessionId,
        error: error instanceof Error ? error.message : String(error),
      });
    } finally {
      this.summarizationInProgress.delete(summarizationKey);
    }
  }

  /**
   * True only for keys holding a conversation BLOB — the sole key type these
   * scan-then-GET paths may read.
   *
   * `${keyPrefix}*` also matches the companion message LISTs and, when a
   * custom key prefix does not end in `conversation:`, the user-index SETs
   * (whose derived prefix then collapses onto `keyPrefix`). `GET` against
   * either raises WRONGTYPE, and counting them would inflate session totals.
   */
  private isConversationBlobKey(key: string): boolean {
    return (
      !isSessionMessagesKey(key) &&
      !key.endsWith(":sessions") &&
      !key.startsWith(this.redisConfig.userSessionsKeyPrefix)
    );
  }

  /**
   * Hydrate a deserialized blob's messages from the companion LIST when the
   * session uses split storage. Legacy blobs (messages inline) pass through
   * untouched — that is what makes the migration backward compatible.
   */
  private async hydrateMessages(
    conversation: RedisConversationObject | null,
    redisKey: string,
  ): Promise<RedisConversationObject | null> {
    if (!conversation || !usesSplitMessageStorage(conversation)) {
      return conversation;
    }
    if (!this.redisClient) {
      return conversation;
    }
    // `getSession` and `buildContextMessages` guard their own GET with
    // `withTimeout`; both now also depend on this read, so leaving it unguarded
    // would let a hung LIST read block the request thread anyway.
    const entries = await withTimeout(
      this.redisClient.lRange(`${redisKey}${MESSAGES_KEY_SUFFIX}`, 0, -1),
      REDIS_TIMEOUT_MS,
    );
    // `lRange` is typed `(string | Buffer)[]` — the client returns Buffers when
    // a connection is opened in binary mode. Normalize rather than assert, so
    // a binary-mode client reads its history instead of throwing on parse.
    conversation.messages = parseStoredMessages(
      entries.map((entry) => entry.toString()),
    );
    return conversation;
  }

  /** Message count without materializing them — LLEN for split sessions. */
  private async countMessages(
    conversation: RedisConversationObject,
    redisKey: string,
  ): Promise<number> {
    if (!usesSplitMessageStorage(conversation) || !this.redisClient) {
      return conversation.messages.length;
    }
    // `lLen` is typed `number | \`${number}\`` (RESP3 can deliver it as a
    // string), and callers add it to numbers — coerce so the count never
    // concatenates instead of summing.
    return Number(
      await withTimeout(
        this.redisClient.lLen(`${redisKey}${MESSAGES_KEY_SUFFIX}`),
        REDIS_TIMEOUT_MS,
      ),
    );
  }

  /** Load a session, messages included, regardless of storage format. */
  private async loadConversation(
    sessionId: string,
    userId?: string,
  ): Promise<RedisConversationObject | null> {
    if (!this.redisClient) {
      return null;
    }
    const redisKey = getSessionKey(this.redisConfig, sessionId, userId);
    return this.hydrateMessages(
      deserializeConversation(await this.redisClient.get(redisKey)),
      redisKey,
    );
  }

  /**
   * Persist a conversation, splitting messages into the companion LIST.
   * `appendFrom` appends only messages from that index onward (the per-turn
   * fast path); omit it to rewrite the LIST wholesale, which is also how a
   * legacy blob gets converted.
   */
  private async persistConversation(
    conversation: RedisConversationObject,
    sessionId: string,
    userId: string | undefined,
    appendFrom?: number,
    writeContext: ConversationErasureWriteContext | undefined = this
      .erasureWriteContext,
  ): Promise<void> {
    if (!this.redisClient) {
      return;
    }
    // One MULTI, not four to six independent commands. The replace path is a
    // DEL followed by an RPUSH, and on the legacy-conversion path the inline
    // blob is the only copy of the history until the SET lands — so a failure
    // between any two of them leaves the session either empty or unrecoverable.
    // Grouping them also collapses the round trips, which is the point of the
    // append-only layout.
    const toPush =
      appendFrom === undefined
        ? conversation.messages
        : conversation.messages.slice(appendFrom);
    await withTimeout(
      fencedSessionPersist(
        this.redisClient,
        this.redisConfig,
        sessionId,
        userId,
        {
          mode: appendFrom === undefined ? "replace" : "append",
          messages: toPush.length > 0 ? encodeStoredMessages(toPush) : [],
          payload: serializeConversationMetadata(conversation),
        },
        writeContext,
      ),
      REDIS_TIMEOUT_MS,
    );
  }

  /**
   * Build context messages for AI prompt injection (TOKEN-BASED)
   * Returns messages from pointer onwards (or all if no pointer)
   * Applies sendToolPreview toggle and hydrates result.result for backward compat
   */
  async buildContextMessages(
    sessionId: string,
    userId?: string,
    enableSummarization?: boolean,
    requestId?: string,
  ): Promise<ChatMessage[]> {
    logger.debug("[RedisConversationMemoryManager] Building context messages", {
      sessionId,
      userId,
      enableSummarization,
    });
    await this.ensureInitialized();
    if (!this.redisClient) {
      logger.warn(
        "[RedisConversationMemoryManager] Redis client not available in buildContextMessages",
      );
      return [];
    }
    const redisClient = this.redisClient;

    // NLK-GAP-012: Add span for buildContext CRUD operation
    return redisTracer.startActiveSpan(
      "memory.buildContext",
      {
        kind: SpanKind.CLIENT,
        attributes: {
          "session.id": sessionId,
          ...(userId && { "user.id": userId }),
        },
      },
      async (span) => {
        try {
          logger.info(
            "[RedisConversationMemoryManager] Building context messages",
            {
              sessionId,
              userId,
              method: "buildContextMessages",
            },
          );

          const redisKey = getSessionKey(this.redisConfig, sessionId, userId);
          const conversationData = await withTimeout(
            redisClient.get(redisKey),
            REDIS_TIMEOUT_MS,
          );
          const conversation = await this.hydrateMessages(
            deserializeConversation(conversationData || null),
            redisKey,
          );

          logger.debug(
            "[RedisConversationMemoryManager] Retrieved conversation for context building",
            {
              sessionId,
              userId,
              conversationFound: !!conversation,
            },
          );

          if (!conversation) {
            span.setAttribute("session.found", false);
            span.setStatus({ code: SpanStatusCode.OK });
            return [];
          }

          const session: SessionMemory = {
            sessionId: conversation.sessionId,
            userId: conversation.userId,
            messages: conversation.messages,
            summarizedUpToMessageId: conversation.summarizedUpToMessageId,
            summarizedMessage: conversation.summarizedMessage,
            tokenThreshold: conversation.tokenThreshold,
            lastTokenCount: conversation.lastTokenCount,
            lastCountedAt: conversation.lastCountedAt,
            createdAt: new Date(conversation.createdAt).getTime(),
            lastActivity: new Date(conversation.updatedAt).getTime(),
          };

          const contextMessages = buildContextFromPointer(session, requestId);

          logger.debug(
            "[RedisConversationMemoryManager] Built context messages from pointer",
            {
              sessionId,
              userId,
              contextMessageCount: contextMessages.length,
              pointerMessageId: session.summarizedUpToMessageId || "none",
            },
          );

          const sendToolPreview =
            this.config?.contextCompaction?.sendToolPreview === true;

          // Map tool_result messages: apply preview toggle + hydrate result.result
          const finalMessages = contextMessages.map((msg) => {
            if (msg.role !== "tool_result") {
              return msg;
            }

            // Toggle: swap content to preview if enabled AND a preview exists
            const content =
              sendToolPreview && msg.metadata?.toolOutputPreview
                ? msg.metadata.toolOutputPreview
                : msg.content;

            // Hydrate result.result from content for backward compatibility
            // (result.result is no longer stored — inferred from content at read time)
            let hydratedResult = msg.result;
            if (msg.result && msg.result.result === undefined) {
              let parsedResult: unknown = content;
              try {
                parsedResult = JSON.parse(content);
              } catch {
                /* plain text — use as-is */
              }
              hydratedResult = { ...msg.result, result: parsedResult };
            }

            logger.debug(
              "[RedisConversationMemoryManager] Processing tool_result message for context",
              {
                sessionId,
                userId,
                messageId: msg.id,
                sendToolPreview,
                hasPreview: !!msg.metadata?.toolOutputPreview,
                contentLength: content ? String(content).length : 0,
                resultHydrated: hydratedResult !== msg.result,
              },
            );

            return { ...msg, content, result: hydratedResult };
          });

          // Tool messages now have real content and participate in context properly.
          // The tool output pruner (Stage 1) handles bounding old tool outputs.

          span.setAttribute("context.message_count", finalMessages.length);
          span.setStatus({ code: SpanStatusCode.OK });
          logger.info(
            "[RedisConversationMemoryManager] Retrieved context messages",
            {
              sessionId,
              userId,
            },
          );

          return finalMessages;
        } catch (error) {
          span.setStatus({
            code: SpanStatusCode.ERROR,
            message: error instanceof Error ? error.message : String(error),
          });
          span.recordException(
            error instanceof Error ? error : new Error(String(error)),
          );
          throw error;
        } finally {
          span.end();
        }
      },
    );
  }

  /**
   * Get session metadata for a specific user session (optimized for listing)
   * Fetches only essential metadata without heavy message arrays
   *
   * @param userId The user identifier
   * @param sessionId The session identifier
   * @returns Session metadata or null if session doesn't exist
   */
  public async getUserSessionMetadata(
    userId: string,
    sessionId: string,
  ): Promise<SessionMetadata | null> {
    logger.debug(
      "[RedisConversationMemoryManager] Getting user session metadata",
      {
        userId,
        sessionId,
      },
    );

    await this.ensureInitialized();

    if (!this.redisClient) {
      logger.warn(
        "[RedisConversationMemoryManager] Redis client not available",
        { userId, sessionId },
      );
      return null;
    }

    try {
      const sessionKey = getSessionKey(this.redisConfig, sessionId, userId);
      const conversationData = await this.redisClient.get(sessionKey);

      if (!conversationData) {
        logger.debug("[RedisConversationMemoryManager] No session data found", {
          userId,
          sessionId,
          sessionKey,
        });
        return null;
      }

      // Deserialize conversation object but extract only metadata
      const conversation = deserializeConversation(conversationData);
      if (conversation) {
        return {
          id: conversation.sessionId,
          title: conversation.title,
          createdAt: conversation.createdAt,
          updatedAt: conversation.updatedAt,
          metadata: conversation.additionalMetadata?.agenticLoopReports
            ? {
                agenticLoopReports:
                  conversation.additionalMetadata.agenticLoopReports,
              }
            : undefined,
        };
      }

      logger.debug(
        "[RedisConversationMemoryManager] No valid conversation data found",
        {
          userId,
          sessionId,
          sessionKey,
        },
      );
      return null;
    } catch (error) {
      logger.error(
        "[RedisConversationMemoryManager] Failed to get user session metadata",
        {
          userId,
          sessionId,
          error: error instanceof Error ? error.message : String(error),
          stack: error instanceof Error ? error.stack : undefined,
        },
      );
      return null;
    }
  }

  /**
   * Get conversation history for a specific user session
   *
   * @param userId The user identifier
   * @param sessionId The session identifier
   * @returns Array of chat messages or null if session doesn't exist
   */
  public async getUserSessionHistory(
    userId: string,
    sessionId: string,
  ): Promise<ChatMessage[] | null> {
    logger.debug(
      "[RedisConversationMemoryManager] Getting user session history via getUserSessionObject",
      {
        userId,
        sessionId,
      },
    );

    try {
      const sessionObject = await this.getUserSessionObject(userId, sessionId);

      if (!sessionObject) {
        logger.debug(
          "[RedisConversationMemoryManager] No session object found, returning null",
          {
            userId,
            sessionId,
          },
        );
        return null;
      }

      return sessionObject.messages;
    } catch (error) {
      logger.error(
        "[RedisConversationMemoryManager] Failed to get user session history via getUserSessionObject",
        {
          userId,
          sessionId,
          error: error instanceof Error ? error.message : String(error),
          errorName: error instanceof Error ? error.name : "UnknownError",
          stack: error instanceof Error ? error.stack : undefined,
        },
      );
      return null;
    }
  }

  /**
   * Get the complete conversation object for a specific user session
   *
   * This method returns the full conversation object including title, metadata,
   * timestamps, and all chat messages. Unlike getUserSessionHistory() which returns
   * only the messages array, this method provides the complete conversation context.
   *
   * @param userId The user identifier who owns the session
   * @param sessionId The unique session identifier
   * @returns Complete conversation object with all data, or null if session doesn't exist
   */
  public async getUserSessionObject(
    userId: string,
    sessionId: string,
  ): Promise<RedisConversationObject | null> {
    logger.debug(
      "[RedisConversationMemoryManager] Getting complete user session object",
      {
        userId,
        sessionId,
        method: "getUserSessionObject",
      },
    );

    // Validate input parameters
    if (!userId || typeof userId !== "string") {
      logger.warn("[RedisConversationMemoryManager] Invalid userId provided", {
        userId,
        sessionId,
      });
      return null;
    }

    if (!sessionId || typeof sessionId !== "string") {
      logger.warn(
        "[RedisConversationMemoryManager] Invalid sessionId provided",
        { userId, sessionId },
      );
      return null;
    }

    await this.ensureInitialized();

    if (!this.redisClient) {
      logger.warn(
        "[RedisConversationMemoryManager] Redis client not available for getUserSessionObject",
        {
          userId,
          sessionId,
        },
      );
      return null;
    }

    try {
      const sessionKey = getSessionKey(this.redisConfig, sessionId, userId);
      const conversationData = await this.redisClient.get(sessionKey);

      if (!conversationData) {
        logger.debug(
          "[RedisConversationMemoryManager] No conversation data found in Redis",
          {
            userId,
            sessionId,
            sessionKey,
          },
        );
        return null;
      }

      // Deserialize the complete conversation object
      const conversation = await this.hydrateMessages(
        deserializeConversation(conversationData),
        sessionKey,
      );
      if (!conversation) {
        logger.debug(
          "[RedisConversationMemoryManager] Failed to deserialize conversation data",
          {
            userId,
            sessionId,
            sessionKey,
            dataLength: conversationData.length,
          },
        );
        return null;
      }

      // Validate conversation object structure
      if (!conversation.messages || !Array.isArray(conversation.messages)) {
        logger.warn(
          "[RedisConversationMemoryManager] Invalid conversation structure - missing messages array",
          {
            userId,
            sessionId,
            hasMessages: !!conversation.messages,
            messagesType: typeof conversation.messages,
          },
        );
        return null;
      }

      return conversation;
    } catch (error) {
      logger.error(
        "[RedisConversationMemoryManager] Failed to get complete user session object",
        {
          userId,
          sessionId,
          error: error instanceof Error ? error.message : String(error),
          errorName: error instanceof Error ? error.name : "UnknownError",
          stack: error instanceof Error ? error.stack : undefined,
        },
      );
      return null;
    }
  }

  /**
   * Announce a stored title. A throwing listener is logged rather than
   * propagated: the title is already persisted, and the caller's catch block
   * reports title-generation failures.
   */
  private emitTitleGenerated(event: ConversationTitleGeneratedEvent): void {
    try {
      this.eventEmitter?.emit("conversation:titleGenerated", event);
    } catch (listenerError) {
      logger.warn(
        "[RedisConversationMemoryManager] conversation:titleGenerated listener threw",
        {
          sessionId: event.sessionId,
          error:
            listenerError instanceof Error
              ? listenerError.message
              : String(listenerError),
        },
      );
    }
  }

  /**
   * Generate a conversation title from the first user message
   * Uses AI to create a concise, descriptive title (5-8 words)
   */
  async generateConversationTitle(userMessage: string): Promise<string> {
    logger.info(
      "[RedisConversationMemoryManager] Generating conversation title",
      {
        userMessageLength: userMessage.length,
        userMessagePreview: ownedPrefix(userMessage, 100),
      },
    );

    try {
      // Create a NeuroLink instance for title generation
      const titleGenerator = new NeuroLink({
        conversationMemory: { enabled: false },
      });

      const defaultTitlePrompt = `Generate a clear, concise, and descriptive title (20-25 letters maximum) for a conversation based on the following user message.
The title must meaningfully reflect the topic or intent of the message.
Do not output anything unrelated, vague, or generic.
Do not say you cannot create a title. Always return a valid title.

User message: "${userMessage}"`;

      const customPrompt = process.env.NEUROLINK_TITLE_PROMPT;
      const titlePrompt = customPrompt
        ? customPrompt.replace(/\$\{userMessage\}/g, userMessage)
        : defaultTitlePrompt;

      const result = await titleGenerator.generate({
        input: { text: titlePrompt },
        provider: this.config.summarizationProvider || "vertex",
        model: this.config.summarizationModel || getDefaultGeminiModel(),
        disableTools: true, // Title generation doesn't need tools — saves ~600 tokens of tool descriptions
      });

      // Clean up the generated title
      let title = result.content?.trim() || "New Conversation";

      // Remove common prefixes/suffixes that might be added by the AI
      title = title.replace(/^(Title:|Here's a title:|The title is:)\s*/i, "");
      title = title.replace(/['"]/g, ""); // Remove quotes
      title = title.replace(/\.$/, ""); // Remove trailing period

      if (title.length < 3) {
        title = "New Conversation";
      }

      logger.info(
        "[RedisConversationMemoryManager] Generated conversation title",
        {
          originalLength: result.content?.length || 0,
          cleanedTitle: title,
          titleLength: title.length,
        },
      );

      return title;
    } catch (error) {
      logger.error(
        "[RedisConversationMemoryManager] Failed to generate conversation title",
        {
          error: error instanceof Error ? error.message : String(error),
          userMessagePreview: ownedPrefix(userMessage, 100),
        },
      );

      // Fallback to a simple title based on the user message
      const fallbackTitle =
        userMessage.length > 30
          ? userMessage.substring(0, 30) + "..."
          : userMessage || "New Conversation";

      return fallbackTitle;
    }
  }

  /**
   * Create summary system message
   */
  public createSummarySystemMessage(
    content: string,
    summarizesFrom?: string,
    summarizesTo?: string,
  ): ChatMessage {
    return {
      id: `summary-${randomUUID()}`,
      role: "system",
      content: `Summary of previous conversation turns:\n\n${content}`,
      timestamp: new Date().toISOString(),
      metadata: {
        isSummary: true,
        summarizesFrom,
        summarizesTo,
      },
    };
  }

  /**
   * Get the raw messages array for a session.
   * Returns the full messages list without context filtering or summarization.
   */
  async getSessionMessages(
    sessionId: string,
    userId?: string,
  ): Promise<ChatMessage[]> {
    await this.ensureInitialized();
    if (!this.redisClient) {
      return [];
    }

    try {
      const redisKey = getSessionKey(this.redisConfig, sessionId, userId);
      const conversationData = await this.redisClient.get(redisKey);
      const conversation = await this.hydrateMessages(
        deserializeConversation(conversationData || null),
        redisKey,
      );
      return conversation?.messages ?? [];
    } catch (error) {
      logger.error(
        "[RedisConversationMemoryManager] Failed to get session messages",
        {
          sessionId,
          userId,
          error: error instanceof Error ? error.message : String(error),
        },
      );
      return [];
    }
  }

  /**
   * Replace the entire messages array for a session.
   * The session must already exist in Redis.
   */
  async setSessionMessages(
    sessionId: string,
    messages: ChatMessage[],
    userId?: string,
  ): Promise<void> {
    await this.ensureInitialized();
    const writeContext = this.erasureWriteContext;
    if (!this.redisClient) {
      throw new ConversationMemoryError(
        "Redis client not initialized",
        "STORAGE_ERROR",
        { sessionId },
      );
    }

    try {
      const redisKey = getSessionKey(this.redisConfig, sessionId, userId);
      const conversationData = await this.redisClient.get(redisKey);
      const conversation = deserializeConversation(conversationData || null);

      if (!conversation) {
        throw new ConversationMemoryError(
          `Session ${sessionId} not found`,
          "STORAGE_ERROR",
          { sessionId },
        );
      }

      conversation.messages = messages;
      conversation.updatedAt = new Date().toISOString();
      // Reset summarization pointers — the old summary no longer applies
      // to the replaced messages array
      conversation.summarizedUpToMessageId = undefined;
      conversation.summarizedMessage = undefined;
      conversation.lastTokenCount = undefined;
      conversation.lastCountedAt = undefined;

      // Wholesale replacement: rewrite the LIST rather than appending.
      await this.persistConversation(
        conversation,
        sessionId,
        userId,
        undefined,
        writeContext,
      );

      logger.debug(
        "[RedisConversationMemoryManager] Session messages replaced",
        {
          sessionId,
          userId,
          messageCount: messages.length,
        },
      );
    } catch (error) {
      if (isErasureFenceRefusal(error)) {
        throw error;
      }
      if (error instanceof ConversationMemoryError) {
        throw error;
      }
      throw new ConversationMemoryError(
        `Failed to set session messages for session ${sessionId}`,
        "STORAGE_ERROR",
        {
          sessionId,
          error: error instanceof Error ? error.message : String(error),
        },
      );
    }
  }

  /**
   * Close Redis connection
   */
  public async close(): Promise<void> {
    if (this.redisClient) {
      await releasePooledRedisClient(this.redisConfig);
      this.redisClient = null;
      this.isInitialized = false;
      logger.info("Redis connection closed");
    }
  }

  /**
   * Get statistics about conversation storage
   */
  public async getStats(): Promise<ConversationMemoryStats> {
    await this.ensureInitialized();

    if (!this.redisClient) {
      return { totalSessions: 0, totalTurns: 0 };
    }

    // Get all session keys using SCAN instead of KEYS to avoid blocking
    const pattern = `${this.redisConfig.keyPrefix}*`;
    const keys = await scanKeys(this.redisClient, pattern);

    logger.debug(
      "[RedisConversationMemoryManager] Got session keys with SCAN",
      {
        pattern,
        keyCount: keys.length,
      },
    );

    // Companion message LISTs share the session key prefix, so the SCAN above
    // returns them too. GET on a LIST raises WRONGTYPE, and counting them as
    // sessions would double `totalSessions` — filter them out exactly as the
    // session listing already skips `:sessions` index keys.
    const sessionKeys = keys.filter((key) => this.isConversationBlobKey(key));

    // Count messages in each session
    let totalTurns = 0;

    for (const key of sessionKeys) {
      const conversationData = await this.redisClient.get(key);
      const conversation = await this.hydrateMessages(
        deserializeConversation(conversationData),
        key,
      );
      if (conversation?.messages) {
        // Pinned skill messages are extra rows inside a turn — exclude them
        // so a skill-activating turn still counts as one turn.
        totalTurns +=
          conversation.messages.filter(
            (msg: ChatMessage) => !msg.metadata?.isSkill,
          ).length / MESSAGES_PER_TURN;
      }
    }

    return {
      totalSessions: sessionKeys.length,
      totalTurns,
    };
  }

  /**
   * Whether this writer participates in the `conversation-erasure-v1` fence.
   * Only participating writers are fenced; others are NOT.
   */
  public getConversationErasureWriterStatus(): ConversationErasureWriterStatus {
    return conversationErasureWriterStatus(this.erasureWriteContext);
  }

  /**
   * Permanently erase one session. Fences participating writers only, and
   * needs a writer initialized with `erasureWriteProtocol:
   * "conversation-erasure-v1"`.
   */
  public async eraseSessionPermanently(
    sessionId: string,
    userId: string,
  ): Promise<ConversationErasureResult> {
    await this.ensureInitialized();
    if (!this.redisClient) {
      throw new ConversationMemoryError(
        "Redis unavailable; erasure unconfirmed",
        "STORAGE_ERROR",
        { sessionId },
      );
    }
    return erasePermanently(
      this.redisClient,
      this.redisConfig,
      sessionId,
      userId,
      this.erasureWriteContext,
    );
  }

  /**
   * Clear a specific session
   */
  public async clearSession(
    sessionId: string,
    userId?: string,
  ): Promise<boolean> {
    await this.ensureInitialized();

    if (!this.redisClient) {
      return false;
    }
    const redisClient = this.redisClient;

    // NLK-GAP-012: Add span for clearSession CRUD operation
    return redisTracer.startActiveSpan(
      "memory.clear",
      {
        kind: SpanKind.CLIENT,
        attributes: {
          "session.id": sessionId,
          ...(userId && { "user.id": userId }),
        },
      },
      async (span) => {
        try {
          const redisKey = getSessionKey(this.redisConfig, sessionId, userId);
          // Delete the companion message LIST as well: leaving it behind would
          // leak the messages and let a re-created session inherit them.
          const result = await withTimeout(
            redisClient.del([redisKey, `${redisKey}${MESSAGES_KEY_SUFFIX}`]),
            REDIS_TIMEOUT_MS,
          );

          if (Number(result) > 0) {
            // Remove session from user's session set
            if (userId) {
              await this.removeUserSession(userId, sessionId);
            }

            span.setAttribute("session.deleted", true);
            span.setStatus({ code: SpanStatusCode.OK });
            logger.info("Redis session cleared", { sessionId });
            return true;
          }

          span.setAttribute("session.deleted", false);
          span.setStatus({ code: SpanStatusCode.OK });
          return false;
        } catch (error) {
          span.setStatus({
            code: SpanStatusCode.ERROR,
            message: error instanceof Error ? error.message : String(error),
          });
          span.recordException(
            error instanceof Error ? error : new Error(String(error)),
          );
          throw error;
        } finally {
          span.end();
        }
      },
    );
  }

  /**
   * Clear all sessions
   */
  public async clearAllSessions(): Promise<void> {
    await this.ensureInitialized();

    if (!this.redisClient) {
      return;
    }

    const conversationPattern = `${this.redisConfig.keyPrefix}*`;
    const userSessionsPattern = `${this.redisConfig.userSessionsKeyPrefix}*`;

    // Use SCAN instead of KEYS to avoid blocking the server
    const conversationKeys = await scanKeys(
      this.redisClient,
      conversationPattern,
    );
    const userSessionsKeys = await scanKeys(
      this.redisClient,
      userSessionsPattern,
    );

    const allKeys = [...conversationKeys, ...userSessionsKeys];

    logger.debug(
      "[RedisConversationMemoryManager] Got all keys with SCAN for clearing",
      {
        conversationPattern,
        userSessionsPattern,
        conversationKeyCount: conversationKeys.length,
        userSessionsKeyCount: userSessionsKeys.length,
        totalKeyCount: allKeys.length,
      },
    );

    if (allKeys.length > 0) {
      // Process keys in batches to avoid blocking Redis for too long
      const batchSize = 100;
      for (let i = 0; i < allKeys.length; i += batchSize) {
        const batch = allKeys.slice(i, i + batchSize);
        await this.redisClient.del(batch);
        logger.debug(
          "[RedisConversationMemoryManager] Cleared batch of sessions and user mappings",
          {
            batchIndex: Math.floor(i / batchSize) + 1,
            batchSize: batch.length,
            totalProcessed: i + batch.length,
            totalKeys: allKeys.length,
          },
        );
      }

      logger.info("All Redis sessions and user session mappings cleared", {
        clearedCount: allKeys.length,
        conversationSessions: conversationKeys.length,
        userSessionMappings: userSessionsKeys.length,
      });
    }
  }

  /**
   * Ensure Redis client is initialized
   */
  private async ensureInitialized(): Promise<void> {
    logger.debug("[RedisConversationMemoryManager] Ensuring initialization");
    if (!this.isInitialized) {
      logger.debug(
        "[RedisConversationMemoryManager] Not initialized, initializing now",
      );
      await this.initialize();
    } else {
      logger.debug("[RedisConversationMemoryManager] Already initialized");
    }
  }

  /**
   * Get session metadata for all sessions of a user (optimized for listing)
   * Returns only essential metadata without heavy message arrays
   *
   * @param userId The user identifier
   * @returns Array of session metadata objects
   */
  public async getUserAllSessionsHistory(
    userId: string,
  ): Promise<SessionMetadata[]> {
    await this.ensureInitialized();

    if (!this.redisClient) {
      logger.warn(
        "[RedisConversationMemoryManager] Redis client not available",
        { userId },
      );
      return [];
    }

    const results: SessionMetadata[] = [];

    try {
      // Get all session IDs for the user using existing method
      const sessionIds = await this.getUserSessions(userId);

      if (sessionIds.length === 0) {
        return results;
      }

      // Fetch metadata for each session using our optimized helper method
      for (const sessionId of sessionIds) {
        try {
          const metadata = await this.getUserSessionMetadata(userId, sessionId);

          if (metadata) {
            results.push(metadata);
          } else {
            logger.debug(
              "[RedisConversationMemoryManager] Empty or missing session metadata - removing from user history",
              {
                userId,
                sessionId,
              },
            );
            await this.removeUserSession(userId, sessionId);
          }
        } catch (sessionError) {
          logger.error(
            "[RedisConversationMemoryManager] Failed to get session metadata",
            {
              userId,
              sessionId,
              error:
                sessionError instanceof Error
                  ? sessionError.message
                  : String(sessionError),
            },
          );
        }
      }

      return results;
    } catch (error) {
      logger.error(
        "[RedisConversationMemoryManager] Failed to get user all sessions metadata",
        {
          userId,
          error: error instanceof Error ? error.message : String(error),
          stack: error instanceof Error ? error.stack : undefined,
        },
      );
      return results;
    }
  }

  /**
   * List all sessions with metadata for CLI/API usage
   * Implements IConversationMemoryManager.listSessions
   * @param userId - Optional user identifier to filter sessions
   * @returns Array of session list items with metadata
   */
  public async listSessions(userId?: string): Promise<SessionListItem[]> {
    await this.ensureInitialized();
    if (!this.redisClient) {
      return [];
    }

    const now = Date.now();
    const list: SessionListItem[] = [];

    if (userId) {
      // List sessions for a specific user
      const sessionIds = await this.getUserSessions(userId);
      for (const sessionId of sessionIds) {
        const session = await this.getUserSessionObject(userId, sessionId);
        if (!session) {
          continue;
        }
        list.push({
          id: session.sessionId,
          title: session.title || session.sessionId,
          createdAt: session.createdAt,
          updatedAt: session.updatedAt,
          userId: session.userId,
          messageCount: session.messages.length,
          lastActive: this.formatTimeAgo(
            now - new Date(session.updatedAt).getTime(),
          ),
        });
      }
    } else {
      // List all sessions across all users by scanning Redis keys
      const keys = await scanKeys(
        this.redisClient,
        `${this.redisConfig.keyPrefix}*`,
      );
      for (const key of keys) {
        // Skip user session index keys (they end with :sessions) and the
        // companion message LISTs — GET on a LIST raises WRONGTYPE.
        if (!this.isConversationBlobKey(key)) {
          continue;
        }
        const raw = await this.redisClient.get(key);
        if (!raw) {
          continue;
        }
        const session = deserializeConversation(raw);
        if (!session) {
          continue;
        }
        list.push({
          id: session.sessionId,
          title: session.title || session.sessionId,
          createdAt: session.createdAt,
          updatedAt: session.updatedAt,
          userId: session.userId,
          // LLEN for split sessions: the blob's inline array is empty here
          // because this branch reads the raw key without hydrating.
          messageCount: await this.countMessages(session, key),
          lastActive: this.formatTimeAgo(
            now - new Date(session.updatedAt).getTime(),
          ),
        });
      }
    }

    return list.sort(
      (a, b) =>
        new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime(),
    );
  }

  /**
   * Format milliseconds into human-readable time ago string
   */
  private formatTimeAgo(ms: number): string {
    const seconds = Math.floor(ms / 1000);
    const minutes = Math.floor(seconds / 60);
    const hours = Math.floor(minutes / 60);
    const days = Math.floor(hours / 24);

    if (days > 0) {
      return `${days} day${days > 1 ? "s" : ""} ago`;
    }
    if (hours > 0) {
      return `${hours} hour${hours > 1 ? "s" : ""} ago`;
    }
    if (minutes > 0) {
      return `${minutes} minute${minutes > 1 ? "s" : ""} ago`;
    }
    return "just now";
  }

  /**
   * Clean up stale pending tool execution data
   * Removes data older than 5 minutes to prevent memory leaks
   */
  private cleanupStalePendingData(): void {
    const fiveMinutesAgo = Date.now() - 5 * 60 * 1000;
    const keysToDelete: string[] = [];

    for (const [key, data] of this.pendingToolExecutions) {
      if (data.timestamp < fiveMinutesAgo) {
        keysToDelete.push(key);
      }
    }

    if (keysToDelete.length > 0) {
      logger.debug(
        "[RedisConversationMemoryManager] Cleaning up stale pending tool data",
        {
          stalePendingKeys: keysToDelete.length,
          totalPendingKeys: this.pendingToolExecutions.size,
        },
      );

      keysToDelete.forEach((key) => this.pendingToolExecutions.delete(key));
    }
  }

  /**
   * Flush pending tool execution data for a session and merge into conversation
   */
  private async flushPendingToolData(
    conversation: { messages: ChatMessage[] },
    sessionId: string,
    userId: string,
  ): Promise<void> {
    const pendingKey = `${sessionId}:${userId}`;
    const pendingData = this.pendingToolExecutions.get(pendingKey);

    if (!pendingData) {
      logger.debug(
        "[RedisConversationMemoryManager] No pending tool data to flush",
        {
          sessionId,
          userId,
          pendingKey,
        },
      );
      return;
    }

    logger.debug(
      "[RedisConversationMemoryManager] Flushing pending tool data",
      {
        sessionId,
        userId,
        toolCallsCount: pendingData.toolCalls.length,
        toolResultsCount: pendingData.toolResults.length,
      },
    );

    try {
      // Create a mapping from toolCallId to toolName for matching tool results
      const toolCallMap = new Map<string, string>();

      // Create separate messages for tool calls and build the mapping
      for (const toolCall of pendingData.toolCalls) {
        const toolCallId = toolCall.toolCallId ?? "";
        const toolName = toolCall.toolName ?? "";

        // Store in mapping for tool results
        toolCallMap.set(toolCallId, toolName);

        const toolCallMessage: ChatMessage = {
          id: randomUUID(),
          timestamp:
            toolCall.timestamp?.toISOString() || this.generateTimestamp(),
          role: "tool_call",
          content: "", // Can be empty for tool calls
          tool: toolName,
          // Persisted so repairToolPairs can pair by ID rather than adjacency —
          // a parallel batch writes all calls before any result, so position
          // carries no pairing information.
          ...(toolCallId ? { toolCallId } : {}),
          args: (toolCall.args ||
            toolCall.arguments ||
            toolCall.parameters ||
            {}) as Record<string, unknown>,
          metadata: {
            ...(toolCall.thoughtSignature
              ? { thoughtSignature: String(toolCall.thoughtSignature) }
              : {}),
            ...(toolCall.stepIndex !== null && toolCall.stepIndex !== undefined
              ? { stepIndex: Number(toolCall.stepIndex) }
              : {}),
          },
        };
        conversation.messages.push(toolCallMessage);
      }

      // Create separate messages for tool results using the mapping
      for (const toolResult of pendingData.toolResults) {
        const toolCallId = String(
          toolResult.toolCallId || toolResult.id || "unknown",
        );
        const toolName =
          toolCallMap.get(toolCallId) ||
          String(toolResult.toolName || "unknown");
        const toolResultRecord = toolResult as Record<string, unknown>;
        const selectedResultField =
          "output" in toolResultRecord ? "output" : "result";
        const toolResultValue =
          selectedResultField === "output"
            ? toolResultRecord.output
            : toolResult.result;

        // Serialize the tool result to string for content field
        let serializedResult: string;
        if (typeof toolResultValue === "string") {
          serializedResult = toolResultValue;
        } else if (toolResultValue === undefined || toolResultValue === null) {
          serializedResult = String(toolResultValue ?? "null");
        } else {
          try {
            serializedResult = JSON.stringify(toolResultValue, null, 2);
          } catch (serializeError) {
            serializedResult = `[Serialization failed: ${serializeError instanceof Error ? serializeError.message : String(serializeError)}]`;
          }
        }

        // Generate preview (uses existing config fields that were previously unused)
        const { preview, truncated, originalSize } = generateToolOutputPreview(
          serializedResult,
          {
            maxBytes: this.config?.contextCompaction?.maxToolOutputBytes,
            maxLines: this.config?.contextCompaction?.maxToolOutputLines,
          },
        );

        // Extract artifact ID if this result was externalized by McpOutputNormalizer.
        // The surrogate carries `_meta.neurolinkArtifactId` on the raw result object.
        let artifactId: string | undefined;
        try {
          const rawResult = toolResultValue;
          if (rawResult && typeof rawResult === "object") {
            const meta = (rawResult as Record<string, unknown>)._meta;
            if (meta && typeof meta === "object") {
              const idValue = (meta as Record<string, unknown>)[
                NEUROLINK_ARTIFACT_ID_KEY
              ];
              if (typeof idValue === "string") {
                artifactId = idValue;
              }
            }
          }
        } catch {
          // Ignore extraction errors — artifact ID is best-effort metadata
        }

        // Build metadata — only store preview when truncation occurred (no duplication)
        const metadata: ChatMessageMetadata = {
          truncated,
          ...(truncated && { toolOutputPreview: preview }),
          ...(truncated && { originalSize }),
          ...(artifactId && { artifactId }),
          ...(toolResult.stepIndex !== null &&
          toolResult.stepIndex !== undefined
            ? { stepIndex: Number(toolResult.stepIndex) }
            : {}),
        };

        // Build result — success/error metadata only, NOT the output data.
        // An `isError: true` payload the tool RETURNED (converted throw,
        // breaker refusal, MCP failure) is a failure as much as a thrown one,
        // and is flagged here so replay never reports it as "→ ok".
        const resultError =
          toolResult.error !== undefined && toolResult.error !== null
            ? String(toolResult.error)
            : extractIsErrorText(toolResultValue);
        const result: ToolResultData = {
          success: resultError === undefined,
          // result.result intentionally NOT stored — inferred from content at read time
          error: resultError,
        };

        const toolResultMessage: ChatMessage = {
          id: randomUUID(),
          timestamp:
            toolResult.timestamp?.toISOString() || this.generateTimestamp(),
          role: "tool_result",
          content: serializedResult, // Full output (was "")
          tool: toolName,
          // Only a REAL id is persisted: the "unknown" sentinel above would
          // otherwise collide across every unidentifiable result and pair them
          // to each other. Absent id falls back to legacy positional pairing.
          ...(toolCallId && toolCallId !== "unknown" ? { toolCallId } : {}),
          result,
          metadata,
        };

        conversation.messages.push(toolResultMessage);
      }

      logger.debug(
        "[RedisConversationMemoryManager] Successfully flushed pending tool data",
        {
          sessionId,
          userId,
          toolMessagesAdded:
            pendingData.toolCalls.length + pendingData.toolResults.length,
          totalMessages: conversation.messages.length,
        },
      );
    } finally {
      // Always clean up pending data, even on failure, to prevent infinite retry loops
      this.pendingToolExecutions.delete(pendingKey);
    }
  }

  /**
   * Update agentic loop report metadata for a conversation session.
   * Upserts a report entry by reportId — updates existing or adds new.
   * Follows the read → patch → write pattern (same as title generation).
   *
   * @param sessionId The session identifier
   * @param userId The user identifier (optional)
   * @param report The report metadata to upsert
   */
  public async updateAgenticLoopReport(
    sessionId: string,
    userId: string | undefined,
    report: AgenticLoopReportMetadata,
  ): Promise<void> {
    logger.debug(
      "[RedisConversationMemoryManager] Updating agentic loop report",
      {
        sessionId,
        userId,
        reportId: report.reportId,
        reportType: report.reportType,
        reportStatus: report.reportStatus,
      },
    );

    await this.ensureInitialized();
    const writeContext = this.erasureWriteContext;

    if (!this.redisClient) {
      logger.warn(
        "[RedisConversationMemoryManager] Redis client not available for report update",
        { sessionId, userId },
      );
      return;
    }

    try {
      const redisKey = getSessionKey(
        this.redisConfig,
        sessionId,
        userId || undefined,
      );
      const conversationData = await withTimeout(
        this.redisClient.get(redisKey),
        5000,
      );

      if (!conversationData) {
        logger.warn(
          "[RedisConversationMemoryManager] No conversation found for report update",
          { sessionId, userId },
        );
        return;
      }

      const conversation = deserializeConversation(conversationData);
      if (!conversation) {
        logger.warn(
          "[RedisConversationMemoryManager] Failed to deserialize conversation for report update",
          { sessionId, userId },
        );
        return;
      }

      // Initialize additionalMetadata and agenticLoopReports if needed
      if (!conversation.additionalMetadata) {
        conversation.additionalMetadata = {};
      }
      if (!conversation.additionalMetadata.agenticLoopReports) {
        conversation.additionalMetadata.agenticLoopReports = [];
      }

      // Upsert: find existing report by reportId and update, or push new entry
      const existingIndex =
        conversation.additionalMetadata.agenticLoopReports.findIndex(
          (r) => r.reportId === report.reportId,
        );

      if (existingIndex >= 0) {
        conversation.additionalMetadata.agenticLoopReports[existingIndex] =
          report;
        logger.debug(
          "[RedisConversationMemoryManager] Updated existing agentic loop report",
          { sessionId, reportId: report.reportId },
        );
      } else {
        conversation.additionalMetadata.agenticLoopReports.push(report);
        logger.debug(
          "[RedisConversationMemoryManager] Added new agentic loop report",
          { sessionId, reportId: report.reportId },
        );
      }

      conversation.updatedAt = new Date().toISOString();

      // Write back to Redis. Metadata-only change, so the companion LIST is
      // untouched — but the split marker must survive (see the summarization
      // writeback above for why dropping it loses messages).
      const serializedData = usesSplitMessageStorage(conversation)
        ? serializeConversationMetadata(conversation)
        : serializeConversation(conversation);
      await withTimeout(
        fencedSessionMetadataWrite(
          this.redisClient,
          this.redisConfig,
          sessionId,
          userId || undefined,
          serializedData,
          writeContext,
        ),
        5000,
      );

      logger.info(
        "[RedisConversationMemoryManager] Successfully updated agentic loop report",
        {
          sessionId,
          userId,
          reportId: report.reportId,
          reportStatus: report.reportStatus,
        },
      );
    } catch (error) {
      if (isErasureFenceRefusal(error)) {
        throw error;
      }
      logger.error(
        "[RedisConversationMemoryManager] Failed to update agentic loop report",
        {
          sessionId,
          userId,
          reportId: report.reportId,
          error: error instanceof Error ? error.message : String(error),
        },
      );
      throw new ConversationMemoryError(
        "Failed to update agentic loop report",
        "STORAGE_ERROR",
        {
          sessionId,
          userId,
          reportId: report.reportId,
          error: error instanceof Error ? error.message : String(error),
        },
      );
    }
  }
}
