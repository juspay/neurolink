/**
 * Realtime Voice API Infrastructure
 *
 * Base handler and processor for realtime voice communication.
 * Supports bidirectional audio streaming with providers like OpenAI and Gemini.
 *
 * @module voice/RealtimeVoiceAPI
 */

import { logger } from "../utils/logger.js";
import type {
  MediaCredentialFactory,
  MediaCredentialsCarrier,
  TTSAudioFormat,
  RealtimeAudioChunk,
  RealtimeConfig,
  RealtimeEventHandlers,
  RealtimeHandler,
  RealtimeSession,
  RealtimeSessionState,
} from "../types/index.js";
import { RealtimeError } from "./errors.js";
import {
  DEFAULT_REALTIME_CONFIG,
  REALTIME_ERROR_CODES,
} from "../types/index.js";
import { ErrorCategory, ErrorSeverity } from "../constants/enums.js";
import { HandlerRegistry } from "../core/handlerRegistry.js";
import { MediaCredentialFactories } from "../utils/mediaCredentials.js";
import { getCredentialPolicy } from "../utils/credentialPolicy.js";

/**
 * Realtime Processor class for orchestrating realtime voice operations
 *
 * Provides a unified interface for realtime voice across multiple providers.
 *
 * @example
 * ```typescript
 * // Register a handler (typically done in providerRegistry.ts on startup)
 * RealtimeProcessor.registerHandler('openai-realtime', openaiHandler);
 *
 * // Connect to a session — the first arg is the registered handler key,
 * // and `config.provider` must match the same key.
 * const session = await RealtimeProcessor.connect('openai-realtime', {
 *   provider: 'openai-realtime',
 *   voice: 'alloy',
 *   systemPrompt: 'You are a helpful assistant.'
 * });
 *
 * // Send audio
 * await RealtimeProcessor.sendAudio('openai-realtime', audioBuffer);
 *
 * // Disconnect
 * await RealtimeProcessor.disconnect('openai-realtime');
 * ```
 */
export class RealtimeProcessor {
  /**
   * Handler registry mapping provider names to Realtime handlers
   */
  private static readonly registry = new HandlerRegistry<RealtimeHandler>(
    "RealtimeProcessor",
  );

  /**
   * Active sessions by provider
   */
  private static readonly sessions = new Map<string, RealtimeSession>();

  /**
   * Credential-aware constructors, by provider name. A `connect()` that
   * brings a `credentials.realtime` slice (or `config.apiKey`), or runs under
   * `strictCredentials`, gets a handler built from it instead of the shared
   * one.
   */
  private static readonly credentialFactories =
    new MediaCredentialFactories<RealtimeHandler>("realtime", false);

  /**
   * Handlers built for one session from the caller's credentials, by
   * provider name. While one is connected it is the provider's handler, so
   * `sendAudio` / `disconnect` / the rest reach the session `connect()`
   * opened. Removed on disconnect.
   */
  private static readonly sessionHandlers = new Map<string, RealtimeHandler>();

  /** Register how a provider is built from a `credentials.realtime` slice. */
  static registerCredentialFactory(
    names: readonly string[],
    factory: MediaCredentialFactory<RealtimeHandler>,
  ): void {
    this.credentialFactories.register(names, factory);
  }

  /**
   * Who opened each credential-owned session: the credential policy in force
   * at `connect()` and the slice it was built from.
   */
  private static readonly sessionOwners = new Map<
    string,
    { policy: unknown; fingerprint: string | undefined }
  >();

  /**
   * Whether the current scope may use the credential-owned session on this
   * provider. Host code (no credential scope) may; a call in a credential
   * scope may only if it is the scope that opened the session or brings the
   * same credentials. Another tenant's scope must not reach the session.
   */
  private static mayUseSession(provider: string): boolean {
    const owner = this.sessionOwners.get(provider.toLowerCase());
    const policy = getCredentialPolicy();
    if (!owner || policy === undefined || policy === owner.policy) {
      return true;
    }
    const current = this.credentialFactories.sliceFingerprint(provider);
    return current !== undefined && current === owner.fingerprint;
  }

  /**
   * The handler holding this provider's session, else the shared one. A
   * session opened from another credential scope is not visible: the shared
   * handler (with no session of that caller's) is returned instead.
   */
  private static activeHandler(provider: string): RealtimeHandler | undefined {
    const owned = this.sessionHandlers.get(provider.toLowerCase());
    if (owned && this.mayUseSession(provider)) {
      return owned;
    }
    return this.getHandler(provider);
  }

  /**
   * Register a Realtime handler for a specific provider
   *
   * @param providerName - Provider identifier (e.g., 'openai', 'gemini')
   * @param handler - Realtime handler implementation
   */
  static registerHandler(providerName: string, handler: RealtimeHandler): void {
    const normalizedName = providerName
      ? providerName.toLowerCase()
      : providerName;
    this.registry.register(providerName, handler);
    logger.debug(
      `[RealtimeProcessor] Registered Realtime handler for provider: ${normalizedName}`,
    );
  }

  /**
   * Get a registered Realtime handler by provider name.
   *
   * Exposed publicly so module-level auto-registration code can reuse an
   * already-registered primary handler when backfilling its aliases.
   */
  static getHandler(providerName: string): RealtimeHandler | undefined {
    return this.registry.get(providerName);
  }

  /**
   * Check if a provider is supported
   */
  static supports(providerName: string): boolean {
    return this.registry.supports(providerName);
  }

  /**
   * Get list of all registered providers
   */
  static getProviders(): string[] {
    return this.registry.list();
  }

  /**
   * Connect to a realtime session
   *
   * @param provider - Provider identifier
   * @param config - Session configuration
   * @param handlers - Event handlers
   * @param credentials - Per-call credentials; the `realtime` slice reaches
   *   the handler and beats the environment, and `config.apiKey` beats the
   *   slice's key. Omitted, the credentials of the NeuroLink call in
   *   progress apply. Under `strictCredentials` a missing key is the
   *   `MISSING_CREDENTIAL` error, thrown before any connection is opened.
   * @returns Session information
   */
  static async connect(
    provider: string,
    config: RealtimeConfig,
    handlers?: RealtimeEventHandlers,
    credentials?: MediaCredentialsCarrier,
  ): Promise<RealtimeSession> {
    const key = provider.toLowerCase();
    // One session per provider name: a second connect is refused whichever
    // handler holds the first, including while the first is still opening
    // (its handler does not report connected until the socket is up, and a
    // second call would otherwise replace it and orphan the first session).
    if (
      this.connecting.has(key) ||
      this.sessionHandlers.get(key)?.isConnected() ||
      this.getHandler(provider)?.isConnected()
    ) {
      throw RealtimeError.sessionAlreadyActive(provider);
    }
    this.connecting.add(key);
    try {
      return await this.connectReserved(
        provider,
        key,
        config,
        handlers,
        credentials,
      );
    } finally {
      this.connecting.delete(key);
    }
  }

  /** Provider names with a connect in progress. */
  private static connecting = new Set<string>();

  private static async connectReserved(
    provider: string,
    key: string,
    config: RealtimeConfig,
    handlers: RealtimeEventHandlers | undefined,
    credentials: MediaCredentialsCarrier | undefined,
  ): Promise<RealtimeSession> {
    if (!this.credentialFactories.has(provider)) {
      // Reached without ProviderRegistry: load the credential-aware
      // constructors. Registers no shared handler.
      const { registerRealtimeCredentialFactories } =
        await import("./index.js");
      registerRealtimeCredentialFactories();
    }
    const owned = this.credentialFactories.resolve(
      provider,
      credentials,
      config.apiKey ? { apiKey: config.apiKey } : undefined,
    );
    const handler = owned ?? this.getHandler(provider);

    if (!handler) {
      throw RealtimeError.providerNotSupported(provider, this.registry.list());
    }

    if (!handler.isConfigured()) {
      throw RealtimeError.providerNotConfigured(provider);
    }

    // Check for existing session
    if (handler.isConnected()) {
      throw RealtimeError.sessionAlreadyActive(provider);
    }

    // Recorded only once the checks above passed: a handler that is not
    // configured, or a refused connect, leaves nothing behind.
    if (owned) {
      this.sessionHandlers.set(key, owned);
      this.sessionOwners.set(key, {
        policy: getCredentialPolicy(),
        fingerprint: this.credentialFactories.sliceFingerprint(
          provider,
          credentials,
          config.apiKey ? { apiKey: config.apiKey } : undefined,
        ),
      });
    } else {
      this.sessionHandlers.delete(key);
      this.sessionOwners.delete(key);
    }

    // Merge with defaults
    const mergedConfig: RealtimeConfig = {
      ...DEFAULT_REALTIME_CONFIG,
      ...config,
    };

    // Register event handlers if provided
    if (handlers) {
      handler.on(handlers);
    }

    try {
      logger.debug(`[RealtimeProcessor] Connecting to provider: ${provider}`);

      const session = await handler.connect(mergedConfig);
      this.sessions.set(key, session);

      logger.info(
        `[RealtimeProcessor] Connected to ${provider} session: ${session.id}`,
      );

      return session;
    } catch (err: unknown) {
      if (handlers) {
        handler.off();
      }
      if (owned) {
        this.sessionHandlers.delete(key);
        this.sessionOwners.delete(key);
      }

      if (err instanceof RealtimeError) {
        throw err;
      }

      const errorMessage =
        err instanceof Error ? err.message : String(err || "Unknown error");
      throw RealtimeError.connectionFailed(
        errorMessage,
        provider,
        err instanceof Error ? err : undefined,
      );
    }
  }

  /**
   * Disconnect from a realtime session
   *
   * @param provider - Provider identifier
   */
  static async disconnect(provider: string): Promise<void> {
    const handler = this.activeHandler(provider);

    if (!handler) {
      throw RealtimeError.providerNotSupported(provider, this.registry.list());
    }

    if (!handler.isConnected()) {
      logger.warn(
        `[RealtimeProcessor] No active session for provider: ${provider}`,
      );
      return;
    }

    try {
      await handler.disconnect();
      this.sessions.delete(provider.toLowerCase());
      if (this.sessionHandlers.get(provider.toLowerCase()) === handler) {
        this.sessionHandlers.delete(provider.toLowerCase());
        this.sessionOwners.delete(provider.toLowerCase());
      }
      handler.off();

      logger.info(`[RealtimeProcessor] Disconnected from ${provider}`);
    } catch (err: unknown) {
      if (err instanceof RealtimeError) {
        throw err;
      }

      const errorMessage =
        err instanceof Error ? err.message : String(err || "Unknown error");
      throw RealtimeError.protocolError(
        `Disconnect failed: ${errorMessage}`,
        provider,
        err instanceof Error ? err : undefined,
      );
    }
  }

  /**
   * Send audio to a realtime session
   *
   * @param provider - Provider identifier
   * @param audio - Audio data
   */
  static async sendAudio(
    provider: string,
    audio: Buffer | RealtimeAudioChunk,
  ): Promise<void> {
    const handler = this.activeHandler(provider);

    if (!handler) {
      throw RealtimeError.providerNotSupported(provider, this.registry.list());
    }

    if (!handler.isConnected()) {
      throw RealtimeError.sessionNotActive(provider);
    }

    try {
      await handler.sendAudio(audio);
    } catch (err: unknown) {
      if (err instanceof RealtimeError) {
        throw err;
      }

      const errorMessage =
        err instanceof Error ? err.message : String(err || "Unknown error");
      throw RealtimeError.audioStreamError(errorMessage, provider);
    }
  }

  /**
   * Send text to a realtime session
   *
   * @param provider - Provider identifier
   * @param text - Text to send
   */
  static async sendText(provider: string, text: string): Promise<void> {
    const handler = this.activeHandler(provider);

    if (!handler) {
      throw RealtimeError.providerNotSupported(provider, this.registry.list());
    }

    if (!handler.isConnected()) {
      throw RealtimeError.sessionNotActive(provider);
    }

    if (!handler.sendText) {
      throw new RealtimeError({
        code: REALTIME_ERROR_CODES.PROTOCOL_ERROR,
        message: `Provider "${provider}" does not support text input`,
        category: ErrorCategory.VALIDATION,
        severity: ErrorSeverity.MEDIUM,
        context: { provider },
      });
    }

    // Normalize provider exceptions into RealtimeError so callers see a
    // consistent error taxonomy across sendAudio/sendText/triggerResponse/
    // cancelResponse — previously raw provider errors leaked from the
    // text/control paths while sendAudio wrapped them (CodeRabbit review).
    try {
      await handler.sendText(text);
    } catch (err) {
      if (err instanceof RealtimeError) {
        throw err;
      }
      throw new RealtimeError({
        code: REALTIME_ERROR_CODES.PROTOCOL_ERROR,
        message: `sendText failed: ${err instanceof Error ? err.message : String(err)}`,
        category: ErrorCategory.NETWORK,
        severity: ErrorSeverity.MEDIUM,
        retriable: true,
        context: { provider },
        originalError: err instanceof Error ? err : undefined,
      });
    }
  }

  /**
   * Trigger a response from the model (manual turn detection)
   *
   * @param provider - Provider identifier
   */
  static async triggerResponse(provider: string): Promise<void> {
    const handler = this.activeHandler(provider);

    if (!handler) {
      throw RealtimeError.providerNotSupported(provider, this.registry.list());
    }

    if (!handler.isConnected()) {
      throw RealtimeError.sessionNotActive(provider);
    }

    if (handler.triggerResponse) {
      try {
        await handler.triggerResponse();
      } catch (err) {
        if (err instanceof RealtimeError) {
          throw err;
        }
        throw new RealtimeError({
          code: REALTIME_ERROR_CODES.PROTOCOL_ERROR,
          message: `triggerResponse failed: ${err instanceof Error ? err.message : String(err)}`,
          category: ErrorCategory.NETWORK,
          severity: ErrorSeverity.MEDIUM,
          retriable: true,
          context: { provider },
          originalError: err instanceof Error ? err : undefined,
        });
      }
    }
  }

  /**
   * Cancel the current response
   *
   * @param provider - Provider identifier
   */
  static async cancelResponse(provider: string): Promise<void> {
    const handler = this.activeHandler(provider);

    if (!handler) {
      throw RealtimeError.providerNotSupported(provider, this.registry.list());
    }

    if (!handler.isConnected()) {
      return; // Nothing to cancel
    }

    if (handler.cancelResponse) {
      try {
        await handler.cancelResponse();
      } catch (err) {
        if (err instanceof RealtimeError) {
          throw err;
        }
        throw new RealtimeError({
          code: REALTIME_ERROR_CODES.PROTOCOL_ERROR,
          message: `cancelResponse failed: ${err instanceof Error ? err.message : String(err)}`,
          category: ErrorCategory.NETWORK,
          severity: ErrorSeverity.MEDIUM,
          retriable: true,
          context: { provider },
          originalError: err instanceof Error ? err : undefined,
        });
      }
    }
  }

  /**
   * Get current session for a provider
   *
   * @param provider - Provider identifier
   * @returns Session or null
   */
  static getSession(provider: string): RealtimeSession | null {
    const handler = this.activeHandler(provider);
    return handler?.getSession() ?? null;
  }

  /**
   * Check if a provider has an active session
   *
   * @param provider - Provider identifier
   */
  static isConnected(provider: string): boolean {
    const handler = this.activeHandler(provider);
    return handler?.isConnected() ?? false;
  }

  /**
   * Get supported formats for a provider
   *
   * @param provider - Provider identifier
   */
  static getSupportedFormats(provider: string): TTSAudioFormat[] {
    const handler = this.activeHandler(provider);
    return handler?.getSupportedFormats() ?? [];
  }

  /**
   * Clear all handlers and sessions (for testing)
   */
  static clearHandlers(): void {
    // Disconnect all active sessions
    for (const [provider] of this.sessions) {
      const handler = this.activeHandler(provider);
      if (handler?.isConnected()) {
        handler.disconnect().catch(() => {
          // Ignore errors during cleanup
        });
      }
    }

    this.sessions.clear();
    this.sessionHandlers.clear();
    this.sessionOwners.clear();
    this.registry.clear();
    logger.debug("[RealtimeProcessor] Cleared all handlers and sessions");
  }
}

/**
 * Base Realtime Handler with common functionality
 *
 * Providers can extend this class for common behavior.
 */
export abstract class BaseRealtimeHandler implements RealtimeHandler {
  // Narrow `name` to the validated config provider union so it matches
  // `RealtimeSession.provider` and `RealtimeConfig.provider` — concrete
  // handlers register under one of these exact keys
  // (`registerRealtimeHandler` in providerRegistry.ts).
  abstract readonly name: RealtimeConfig["provider"];

  protected session: RealtimeSession | null = null;
  protected eventHandlers: RealtimeEventHandlers | null = null;
  protected state: RealtimeSessionState = "disconnected";

  abstract connect(config: RealtimeConfig): Promise<RealtimeSession>;
  abstract disconnect(): Promise<void>;
  abstract sendAudio(audio: Buffer | RealtimeAudioChunk): Promise<void>;
  abstract isConfigured(): boolean;
  abstract getSupportedFormats(): TTSAudioFormat[];

  isConnected(): boolean {
    return this.state === "connected";
  }

  getSession(): RealtimeSession | null {
    return this.session;
  }

  on(handlers: RealtimeEventHandlers): void {
    this.eventHandlers = handlers;
  }

  off(): void {
    this.eventHandlers = null;
  }

  /**
   * Emit state change event
   */
  protected emitStateChange(newState: RealtimeSessionState): void {
    this.state = newState;
    if (this.session) {
      this.session.state = newState;
      this.session.lastActivityAt = new Date();
    }
    this.eventHandlers?.onStateChange?.(newState);
  }

  /**
   * Emit audio event
   */
  protected emitAudio(chunk: RealtimeAudioChunk): void {
    this.eventHandlers?.onAudio?.(chunk);
  }

  /**
   * Emit transcript event
   */
  protected emitTranscript(text: string, isFinal: boolean): void {
    this.eventHandlers?.onTranscript?.(text, isFinal);
  }

  /**
   * Emit text event
   */
  protected emitText(text: string, isFinal: boolean): void {
    this.eventHandlers?.onText?.(text, isFinal);
  }

  /**
   * Emit function call event
   */
  protected async emitFunctionCall(
    name: string,
    args: Record<string, unknown>,
  ): Promise<unknown> {
    if (this.eventHandlers?.onFunctionCall) {
      return this.eventHandlers.onFunctionCall(name, args);
    }
    return undefined;
  }

  /**
   * Emit error event
   */
  protected emitError(error: Error): void {
    this.eventHandlers?.onError?.(error);
  }

  /**
   * Emit turn start event
   */
  protected emitTurnStart(): void {
    this.eventHandlers?.onTurnStart?.();
  }

  /**
   * Emit turn end event
   */
  protected emitTurnEnd(): void {
    this.eventHandlers?.onTurnEnd?.();
  }

  /**
   * Create a session object
   */
  protected createSession(id: string, config: RealtimeConfig): RealtimeSession {
    return {
      id,
      state: "connected",
      provider: this.name,
      model: config.model,
      createdAt: new Date(),
      lastActivityAt: new Date(),
      config,
    };
  }
}
