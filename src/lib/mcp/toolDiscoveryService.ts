/**
 * Tool Discovery Service
 * Automatically discovers and registers tools from external MCP servers
 * Handles tool validation, transformation, and lifecycle management
 */

import { EventEmitter } from "events";
import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import { mcpLogger } from "../utils/logger.js";
import {
  globalCircuitBreakerManager,
  CircuitBreakerOpenError,
} from "./mcpCircuitBreaker.js";
import type {
  ExternalMCPToolInfo,
  ExternalMCPToolResult,
  ToolDiscoveryResult,
  ExternalToolExecutionOptions,
  ToolValidationResult,
  ToolRegistryEvents,
  JsonObject,
  JsonValue,
  McpCallContext,
  McpCallMetaProvider,
} from "../types/index.js";
import { isNonNullObject, isObject, isNullish } from "../utils/typeUtils.js";
import {
  validateToolName,
  validateToolDescription,
} from "../utils/parameterValidation.js";
import {
  ErrorFactory,
  isCancelledByCaller,
  throwIfSignalAborted,
  withTimeout,
} from "../utils/errorHandling.js";
import { coerceType } from "../utils/toolCallRepair.js";
import { extractMcpErrorText } from "../utils/mcpErrorText.js";
import { SpanKind, SpanStatusCode } from "@opentelemetry/api";
import { tracers } from "../telemetry/tracers.js";
import { withSpan } from "../telemetry/withSpan.js";
import type { McpOutputNormalizer } from "./mcpOutputNormalizer.js";
import {
  assertCurrentAttemptLive,
  noteToolExecutionStarted,
} from "../utils/turnAttempt.js";

const mcpTracer = tracers.mcp;

/**
 * The arguments as the wire will carry them: a JSON round-trip drops
 * `undefined` members and turns a date into its string. What a call-meta
 * provider is shown (and may sign) is then exactly what is sent.
 */
function wireArguments(parameters: JsonObject): JsonObject {
  const wire: unknown = JSON.parse(JSON.stringify(parameters ?? {}));
  return isObject(wire) ? (wire as JsonObject) : {};
}

/**
 * What a call its caller's signal stopped rejects with. The MCP client
 * rejects a cancelled request with a protocol error that wraps the reason; a
 * caller's own stop surfaces as the abort it is, and a deadline's abort (a
 * TimeoutError reason) keeps the error it has.
 */
function stoppedCallError(signal: AbortSignal, error: unknown): unknown {
  const alreadyAbort = error instanceof Error && error.name === "AbortError";
  return alreadyAbort || !isCancelledByCaller(signal)
    ? error
    : ErrorFactory.aborted(
        signal.reason instanceof Error ? signal.reason : undefined,
      );
}

/**
 * JSON-stringify a value for a Langfuse input/output preview attribute,
 * truncated to a hard cap to stay under span attribute size limits. The
 * returned string is guaranteed to be ≤ maxLen characters; when truncated,
 * the last character is replaced with an ellipsis.
 */
function safeJsonStringify(value: unknown, maxLen: number): string {
  if (maxLen <= 0) {
    return "";
  }
  try {
    const str = JSON.stringify(value);
    if (typeof str !== "string") {
      return "";
    }
    if (str.length <= maxLen) {
      return str;
    }
    return str.slice(0, Math.max(0, maxLen - 1)) + "…";
  } catch {
    return "";
  }
}

/**
 * Match property names that commonly hold secrets. Values under these keys
 * are replaced with `[REDACTED]` before serialization. Case-insensitive.
 * Conservative list — anything matching *here* is masked; the rest of the
 * structure is preserved so Langfuse still gets a meaningful preview.
 */
const SENSITIVE_KEY_PATTERN =
  /^(password|passwd|secret|token|api[_-]?key|apikey|access[_-]?key|authorization|auth|bearer|credential|cookie|session[_-]?id|private[_-]?key|client[_-]?secret|refresh[_-]?token|x-api-key)$/i;

/**
 * Walk a value, producing a structurally-equivalent copy with sensitive-key
 * values masked. Unlike `transformParamsForLogging` (which collapses objects
 * to a "N params" string), this preserves non-sensitive content so Langfuse
 * input/output previews stay useful. Bounded depth guards against cycles.
 */
function redactForPreview(value: unknown, depth = 0): unknown {
  if (depth > 10) {
    return "[...]";
  }
  if (value === null || value === undefined) {
    return value;
  }
  if (typeof value !== "object") {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((v) => redactForPreview(v, depth + 1));
  }
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (SENSITIVE_KEY_PATTERN.test(k)) {
      out[k] = "[REDACTED]";
    } else {
      out[k] = redactForPreview(v, depth + 1);
    }
  }
  return out;
}

/**
 * Default timeout for MCP tool execution operations in milliseconds.
 * Configurable via MCP_TOOL_TIMEOUT env var.
 */
const DEFAULT_TOOL_TIMEOUT = Math.max(
  5000,
  Number(process.env.MCP_TOOL_TIMEOUT) || 60000,
);

/**
 * ToolDiscoveryService
 * Handles automatic tool discovery and registration from external MCP servers
 */
export class ToolDiscoveryService extends EventEmitter {
  private serverToolStorage = new Map<string, ExternalMCPToolInfo[]>();
  private toolRegistry = new Map<string, ExternalMCPToolInfo>();
  private serverTools = new Map<string, Set<string>>();
  private discoveryInProgress = new Set<string>();

  /** Optional normalizer applied to every tool output before it is returned. */
  private outputNormalizer?: McpOutputNormalizer;

  /** Optional provider of each outgoing call's `_meta` (`setCallMetaProvider`). */
  private callMetaProvider?: McpCallMetaProvider;

  constructor() {
    super();
  }

  /**
   * Attach a McpOutputNormalizer.
   * When set, every raw callTool() result is passed through the normalizer
   * before being returned. Oversized outputs are replaced with compact
   * surrogates according to the configured strategy.
   */
  setOutputNormalizer(normalizer: McpOutputNormalizer): void {
    this.outputNormalizer = normalizer;
  }

  /**
   * Install (or, with `undefined`, remove) the provider of each outgoing
   * `tools/call`'s `_meta`. It is asked once per call sent, after the
   * arguments were coerced and validated and before the circuit breaker; a
   * provider that throws fails the call before anything is sent.
   */
  setCallMetaProvider(provider: McpCallMetaProvider | undefined): void {
    this.callMetaProvider = provider;
  }

  /**
   * Discover tools from an external MCP server
   * Startup probes use the fresh connection directly under the same operation
   * deadline, so an ordinary discovery cooldown cannot exhaust reconnects.
   */
  async discoverTools(
    serverId: string,
    client: Client,
    timeout = DEFAULT_TOOL_TIMEOUT,
    isCurrentDiscovery: () => boolean = () => true,
    startupDiscovery = false,
  ): Promise<ToolDiscoveryResult> {
    return withSpan(
      {
        name: "mcp.discoverTools",
        tracer: tracers.mcp,
        attributes: { "mcp.server_id": serverId },
      },
      async (span) => {
        const startTime = Date.now();
        let ownsDiscovery = false;
        try {
          if (!isCurrentDiscovery()) {
            throw new Error(
              `Discovery owner for '${serverId}' is no longer current`,
            );
          }
          // Prevent concurrent discovery for same server
          if (this.discoveryInProgress.has(serverId)) {
            return {
              success: false,
              error: `Discovery already in progress for server: ${serverId}`,
              toolCount: 0,
              tools: [],
              duration: Date.now() - startTime,
              serverId,
            };
          }

          this.discoveryInProgress.add(serverId);
          ownsDiscovery = true;

          mcpLogger.info(
            `[ToolDiscoveryService] Starting tool discovery for server: ${serverId}`,
          );

          const discover = () =>
            this.performToolDiscovery(serverId, client, timeout);
          // A new connection must get its bounded readiness probe even while
          // the ordinary discovery breaker is cooling down. Its transport and
          // operation deadlines still apply; real failures still reject startup.
          const tools = startupDiscovery
            ? await discover()
            : await globalCircuitBreakerManager
                .getBreaker(`tool-discovery-${serverId}`, {
                  failureThreshold: 2,
                  resetTimeout: 60000,
                  operationTimeout: timeout,
                })
                .execute(discover);

          // Register discovered tools
          const registeredTools = await this.registerDiscoveredTools(
            serverId,
            tools,
            isCurrentDiscovery,
          );

          span.setAttribute("mcp.tools_discovered", registeredTools.length);

          const result: ToolDiscoveryResult = {
            success: true,
            toolCount: registeredTools.length,
            tools: registeredTools,
            duration: Date.now() - startTime,
            serverId,
          };

          // Emit discovery completed event
          this.emit("discoveryCompleted", {
            serverId,
            toolCount: registeredTools.length,
            duration: result.duration,
            timestamp: new Date(),
          } satisfies ToolRegistryEvents["discoveryCompleted"]);

          mcpLogger.info(
            `[ToolDiscoveryService] Discovery completed for ${serverId}: ${registeredTools.length} tools`,
          );

          return result;
        } catch (error) {
          const errorMessage =
            error instanceof Error ? error.message : String(error);

          span.setStatus({
            code: SpanStatusCode.ERROR,
            message: errorMessage,
          });
          span.recordException(
            error instanceof Error ? error : new Error(errorMessage),
          );

          mcpLogger.error(
            `[ToolDiscoveryService] Discovery failed for ${serverId}:`,
            error,
          );

          // Emit discovery failed event
          this.emit("discoveryFailed", {
            serverId,
            error: errorMessage,
            timestamp: new Date(),
          } satisfies ToolRegistryEvents["discoveryFailed"]);

          return {
            success: false,
            error: errorMessage,
            toolCount: 0,
            tools: [],
            duration: Date.now() - startTime,
            serverId,
          };
        } finally {
          if (ownsDiscovery) {
            this.discoveryInProgress.delete(serverId);
          }
        }
      },
    );
  }

  /**
   * Perform the actual tool discovery
   */
  private async performToolDiscovery(
    serverId: string,
    client: Client,
    timeout: number,
  ): Promise<Tool[]> {
    // List tools from the MCP server
    const result = await this.raceWithTimeout(
      client.listTools(),
      timeout,
      "Tool discovery timeout",
    );

    if (!result || !result.tools) {
      throw new Error("No tools returned from server");
    }

    mcpLogger.debug(
      `[ToolDiscoveryService] Discovered ${result.tools.length} tools from ${serverId}`,
    );

    return result.tools;
  }

  /**
   * Register discovered tools
   */
  private async registerDiscoveredTools(
    serverId: string,
    tools: Tool[],
    isCurrentDiscovery: () => boolean,
  ): Promise<ExternalMCPToolInfo[]> {
    const registeredTools: ExternalMCPToolInfo[] = [];
    if (!isCurrentDiscovery()) {
      throw new Error(`Discovery owner for '${serverId}' is no longer current`);
    }
    // Clear existing tools for this server
    this.clearServerTools(serverId);

    for (const tool of tools) {
      try {
        const toolInfo = await this.createToolInfo(serverId, tool);
        if (!isCurrentDiscovery()) {
          throw new Error(
            `Discovery owner for '${serverId}' is no longer current`,
          );
        }
        const validation = this.validateTool(toolInfo);

        if (!validation.isValid) {
          mcpLogger.warn(
            `[ToolDiscoveryService] Skipping invalid tool ${tool.name} from ${serverId}:`,
            validation.errors,
          );
          continue;
        }

        // Apply validation metadata
        if (validation.metadata) {
          toolInfo.metadata = {
            ...toolInfo.metadata,
            ...validation.metadata,
          };
        }

        // Register the tool
        const toolKey = this.createToolKey(serverId, tool.name);
        this.toolRegistry.set(toolKey, toolInfo);

        if (!this.serverToolStorage.has(serverId)) {
          this.serverToolStorage.set(serverId, []);
        }
        const serverTools = this.serverToolStorage.get(serverId);
        if (!serverTools) {
          throw new Error(`Server tools storage not found for ${serverId}`);
        }
        // Add tool if not already present
        if (!serverTools.find((t) => t.name === tool.name)) {
          serverTools.push(toolInfo);
        }

        // Track server tools (legacy)
        if (!this.serverTools.has(serverId)) {
          this.serverTools.set(serverId, new Set());
        }
        const serverToolSet = this.serverTools.get(serverId);
        if (serverToolSet) {
          serverToolSet.add(tool.name);
        }

        registeredTools.push(toolInfo);

        // Emit tool registered event
        this.emit("toolRegistered", {
          serverId,
          toolName: tool.name,
          toolInfo,
          timestamp: new Date(),
        } satisfies ToolRegistryEvents["toolRegistered"]);

        mcpLogger.debug(
          `[ToolDiscoveryService] Registered tool: ${tool.name} from ${serverId}`,
        );
      } catch (error) {
        if (!isCurrentDiscovery()) {
          throw error;
        }
        mcpLogger.error(
          `[ToolDiscoveryService] Failed to register tool ${tool.name} from ${serverId}:`,
          error,
        );
      }
    }

    if (!isCurrentDiscovery()) {
      throw new Error(`Discovery owner for '${serverId}' is no longer current`);
    }
    return registeredTools;
  }

  /**
   * Create tool info from MCP tool definition
   */
  private async createToolInfo(
    serverId: string,
    tool: Tool,
  ): Promise<ExternalMCPToolInfo> {
    return {
      name: tool.name,
      description: tool.description || "No description provided",
      serverId,
      inputSchema: tool.inputSchema as JsonObject,
      ...(tool.annotations ? { annotations: { ...tool.annotations } } : {}),
      isAvailable: true,
      stats: {
        totalCalls: 0,
        successfulCalls: 0,
        failedCalls: 0,
        averageExecutionTime: 0,
        lastExecutionTime: 0,
      },
      metadata: {
        category: this.inferToolCategory(tool),
        version: "1.0.0",
        deprecated: false,
      },
    };
  }

  /**
   * Infer tool category from tool definition
   */
  private inferToolCategory(tool: Tool): string {
    const name = tool.name.toLowerCase();
    const description = (tool.description || "").toLowerCase();

    // Common patterns for categorization
    if (name.includes("git") || description.includes("git")) {
      return "version-control";
    }
    if (
      name.includes("file") ||
      name.includes("read") ||
      name.includes("write")
    ) {
      return "file-system";
    }
    if (
      name.includes("api") ||
      name.includes("http") ||
      name.includes("request")
    ) {
      return "api";
    }
    if (
      name.includes("data") ||
      name.includes("query") ||
      name.includes("search")
    ) {
      return "data";
    }
    if (
      name.includes("auth") ||
      name.includes("login") ||
      name.includes("token")
    ) {
      return "authentication";
    }
    if (
      name.includes("deploy") ||
      name.includes("build") ||
      name.includes("ci")
    ) {
      return "deployment";
    }

    return "general";
  }

  /**
   * Validate a tool
   */
  private validateTool(toolInfo: ExternalMCPToolInfo): ToolValidationResult {
    const errors: string[] = [];
    const warnings: string[] = [];

    // Use centralized validation for name
    const nameError = validateToolName(toolInfo.name);
    if (nameError) {
      errors.push(nameError.message);
    }

    // Use centralized validation for description
    const descriptionError = validateToolDescription(toolInfo.description);
    if (descriptionError) {
      warnings.push(descriptionError.message);
    }

    if (!toolInfo.serverId) {
      errors.push("Server ID is required");
    }

    // Schema validation
    if (toolInfo.inputSchema) {
      try {
        JSON.stringify(toolInfo.inputSchema);
      } catch {
        errors.push("Input schema is not valid JSON");
      }
    }

    // Infer metadata
    const metadata: ToolValidationResult["metadata"] = {
      category:
        typeof toolInfo.metadata?.category === "string"
          ? toolInfo.metadata.category
          : "general",
      complexity: this.inferComplexity(toolInfo),
      requiresAuth: this.inferAuthRequirement(toolInfo),
      isDeprecated:
        typeof toolInfo.metadata?.deprecated === "boolean"
          ? toolInfo.metadata.deprecated
          : false,
    };

    return {
      isValid: errors.length === 0,
      errors,
      warnings,
      metadata,
    };
  }

  /**
   * Infer tool complexity
   */
  private inferComplexity(
    toolInfo: ExternalMCPToolInfo,
  ): "simple" | "moderate" | "complex" {
    const schema = toolInfo.inputSchema;

    if (!schema || !schema.properties) {
      return "simple";
    }

    const propertyCount = Object.keys(schema.properties).length;

    if (propertyCount <= 2) {
      return "simple";
    } else if (propertyCount <= 5) {
      return "moderate";
    } else {
      return "complex";
    }
  }

  /**
   * Infer if tool requires authentication
   */
  private inferAuthRequirement(toolInfo: ExternalMCPToolInfo): boolean {
    const name = toolInfo.name.toLowerCase();
    const description = toolInfo.description.toLowerCase();

    return (
      name.includes("auth") ||
      name.includes("login") ||
      name.includes("token") ||
      description.includes("authentication") ||
      description.includes("credentials") ||
      description.includes("permission")
    );
  }

  /**
   * Execute a tool.
   *
   * The MCP client never removes the listener it puts on a request's signal,
   * so each call gets a signal of its own, linked to the caller's only until
   * the call settles: a long-lived turn signal keeps no listener per call.
   */
  async executeTool(
    toolName: string,
    serverId: string,
    client: Client,
    parameters: JsonObject,
    options: ExternalToolExecutionOptions = {},
  ): Promise<ExternalMCPToolResult> {
    const startTime = Date.now();
    const signal = options.signal;
    const callAbort = signal ? new AbortController() : undefined;
    const onAbort = (): void => callAbort?.abort(signal?.reason);

    try {
      // A call its caller already stopped is never sent.
      throwIfSignalAborted(signal);
      signal?.addEventListener("abort", onAbort, { once: true });

      const toolKey = this.createToolKey(serverId, toolName);
      const toolInfo = this.toolRegistry.get(toolKey);

      if (!toolInfo) {
        throw new Error(
          `Tool '${toolName}' not found for server '${serverId}'`,
        );
      }

      if (!toolInfo.isAvailable) {
        throw new Error(`Tool '${toolName}' is not available`);
      }

      // Validate input parameters if requested. Validation coerces
      // recoverable mismatches (numeric strings for number params, "true"
      // for booleans, JSON-encoded objects/arrays) instead of rejecting —
      // a rejection here costs the agent loop a full model round-trip.
      let effectiveParameters = parameters;
      if (options.validateInput !== false) {
        effectiveParameters = this.validateToolParameters(toolInfo, parameters);
      }

      mcpLogger.debug(
        `[ToolDiscoveryService] Executing tool: ${toolName} on ${serverId}`,
        {
          parameters: effectiveParameters,
        },
      );

      // A call from an attempt that already ended is refused here, outside
      // the breaker: it says nothing about this tool's health.
      assertCurrentAttemptLive();

      // The host's `_meta`: a provider that throws fails the call here,
      // before anything is sent and outside the breaker.
      const outgoing = await this.prepareOutgoingCall(
        serverId,
        toolName,
        effectiveParameters,
        options.callContext,
      );
      effectiveParameters = outgoing.args;
      const callMeta = outgoing.meta;
      // Stopped while the provider worked: nothing is sent.
      throwIfSignalAborted(signal);

      // Create circuit breaker for tool execution
      const effectiveTimeout = options.timeout || DEFAULT_TOOL_TIMEOUT;
      const circuitBreaker = globalCircuitBreakerManager.getBreaker(
        `tool-execution-${serverId}-${toolName}`,
        {
          failureThreshold: 3,
          resetTimeout: 30000,
          operationTimeout: effectiveTimeout,
        },
      );

      // Execute tool with circuit breaker protection. `recordResolvedFailure`
      // lets the callback below tell the breaker that a *resolved* MCP
      // isError result is a failure — the MCP client does not throw on a
      // protocol error, so without this the breaker would only ever see a
      // clean resolve and could never open for a tool that fails this way.
      let isErrorResultDetected = false;
      const result = await circuitBreaker.execute(
        async (recordResolvedFailure) => {
          return mcpTracer.startActiveSpan(
            "mcp.callTool",
            {
              kind: SpanKind.CLIENT,
              attributes: {
                "mcp.server_id": serverId,
                "mcp.tool_name": toolName,
                "mcp.timeout_ms": effectiveTimeout,
                "ai.tool.name": toolName,
                "mcp.request": safeJsonStringify(
                  {
                    name: toolName,
                    arguments: redactForPreview(effectiveParameters),
                  },
                  2048,
                ),
              },
            },
            async (callSpan) => {
              try {
                const timeout = effectiveTimeout;
                // Validated and about to be sent: a turn restarted after
                // this point would send the call again.
                noteToolExecutionStarted();
                options.onToolStart?.();
                // Pass the timeout as MCP RequestOptions too: without it the
                // SDK applies its own DEFAULT_REQUEST_TIMEOUT_MSEC (60s), so a
                // configured server timeout above 60s never took effect — the
                // SDK aborted first. The SDK timeout also cancels the transport
                // request and sends a cancellation notification, which the
                // outer Promise.race below (kept as a backstop) cannot do.
                const callResult = await withTimeout(
                  client.callTool(
                    {
                      name: toolName,
                      arguments: effectiveParameters,
                      ...(callMeta && { _meta: callMeta }),
                    },
                    undefined,
                    {
                      timeout: effectiveTimeout,
                      ...(callAbort && { signal: callAbort.signal }),
                    },
                  ),
                  timeout,
                  new Error(`Tool execution timeout: ${toolName}`),
                );
                // A result that settles as the caller stops is dropped like
                // a late one: the caller was told the call did not finish.
                throwIfSignalAborted(signal);
                // Curator P0-1/P0-2: the MCP client does NOT throw on protocol
                // errors — it returns { isError: true, content: [...] }. Detect
                // that pattern so the span status reflects reality.
                const resultObj = callResult as {
                  isError?: unknown;
                  content?: unknown;
                } | null;
                if (resultObj && resultObj.isError === true) {
                  const errorText = extractMcpErrorText(resultObj);
                  callSpan.setStatus({
                    code: SpanStatusCode.ERROR,
                    message: errorText || `Tool ${toolName} returned isError`,
                  });
                  // NLK: count a resolved isError result as a breaker failure
                  // and label completion telemetry as error below — without
                  // throwing, so the protocol result is still returned as-is.
                  isErrorResultDetected = true;
                  recordResolvedFailure(
                    errorText || `Tool ${toolName} returned isError`,
                  );
                } else {
                  callSpan.setStatus({ code: SpanStatusCode.OK });
                }

                // ── MCP output normalization ──────────────────────────────────
                // Intercept here — after receive, before cache, before memory,
                // before LLM context injection. Returns a compact surrogate when
                // the payload exceeds mcp.outputLimits.maxBytes.
                let resultForPreview: unknown = callResult;
                let resultForReturn: unknown = callResult;
                if (this.outputNormalizer) {
                  try {
                    const normalized = await this.outputNormalizer.normalize(
                      callResult,
                      { toolName, serverId },
                    );
                    callSpan.setAttribute(
                      "mcp.output.strategy",
                      normalized.isExternalized ? "externalize" : "inline",
                    );
                    if (normalized.isExternalized) {
                      callSpan.setAttribute(
                        "mcp.output.original_bytes",
                        normalized.originalBytes,
                      );
                    }
                    resultForPreview = normalized.result;
                    resultForReturn = normalized.result;
                  } catch (normErr) {
                    mcpLogger.warn(
                      `[ToolDiscoveryService] McpOutputNormalizer failed for ` +
                        `${toolName}: ${normErr instanceof Error ? normErr.message : String(normErr)} ` +
                        `— returning raw result`,
                    );
                  }
                }
                // ── end normalization ─────────────────────────────────────────

                callSpan.setAttribute(
                  "mcp.response",
                  safeJsonStringify(redactForPreview(resultForPreview), 2048),
                );

                return resultForReturn;
              } catch (err) {
                callSpan.setStatus({
                  code: SpanStatusCode.ERROR,
                  message: (err as Error).message,
                });
                callSpan.recordException(err as Error);
                throw err;
              } finally {
                callSpan.end();
              }
            },
          );
        },
        // A caller-cancelled call says nothing about the tool's health.
        { isCancelled: () => signal?.aborted === true },
      );

      const duration = Date.now() - startTime;

      // Update tool statistics. A resolved isError result is a failed call
      // for completion telemetry purposes even though the wrapper below
      // still returns success:true / data:result unchanged — flipping
      // `success` here would make externalServerManager.executeTool() throw
      // instead of returning the resolved MCP error, which is exactly the
      // "thrown transport error" this fix must not introduce.
      this.updateToolStats(toolKey, !isErrorResultDetected, duration);

      // Validate output if requested
      if (options.validateOutput !== false) {
        this.validateToolOutput(result);
      }

      mcpLogger.debug(
        `[ToolDiscoveryService] Tool execution completed: ${toolName}`,
        {
          duration,
          hasContent: !!(result as { content?: unknown })?.content,
        },
      );

      return {
        success: true,
        data: result,
        isErrorResult: isErrorResultDetected,
        duration,
        metadata: {
          toolName,
          serverId,
          timestamp: Date.now(),
        },
      };
    } catch (error) {
      // The caller stopped the call: that is not a tool failure, and none is
      // counted. The server was sent a cancellation by the MCP client.
      if (signal?.aborted) {
        throw stoppedCallError(signal, error);
      }

      const duration = Date.now() - startTime;
      const errorMessage =
        error instanceof Error ? error.message : String(error);

      this.updateToolStats(
        this.createToolKey(serverId, toolName),
        false,
        duration,
      );

      // Circuit breaker open errors: return a structured isError result with
      // actionable details so AI models understand the tool is temporarily
      // unavailable and should NOT retry until the cooldown expires.
      if (error instanceof CircuitBreakerOpenError) {
        mcpLogger.warn(
          `[ToolDiscoveryService] Tool blocked by circuit breaker: ${toolName} on ${serverId}`,
          {
            breakerState: error.breakerState,
            retryAfter: error.retryAfter,
            retryAfterMs: error.retryAfterMs,
            failureCount: error.failureCount,
          },
        );

        return this.breakerOpenResult(toolName, serverId, error, duration);
      }

      mcpLogger.error(
        `[ToolDiscoveryService] Tool execution failed: ${toolName}`,
        error,
      );

      return {
        success: false,
        error: errorMessage,
        duration,
        metadata: {
          toolName,
          serverId,
          timestamp: Date.now(),
        },
      };
    } finally {
      signal?.removeEventListener("abort", onAbort);
    }
  }

  /**
   * The arguments and `_meta` of an outgoing call. With a call-meta provider
   * installed the arguments are first normalised by a JSON round-trip (exactly
   * what the wire carries: undefined members dropped, dates as strings), so
   * the copy the provider sees (and may sign) is the copy that is sent.
   */
  private async prepareOutgoingCall(
    serverId: string,
    toolName: string,
    parameters: JsonObject,
    callContext?: McpCallContext,
  ): Promise<{ args: JsonObject; meta?: Record<string, unknown> }> {
    if (!this.callMetaProvider) {
      return { args: parameters };
    }
    const args = wireArguments(parameters);
    const provided = await this.callMetaProvider({
      serverId,
      toolName,
      args,
      ...(callContext && { context: callContext }),
    });
    return isNonNullObject(provided) && Object.keys(provided).length > 0
      ? { args, meta: provided }
      : { args };
  }

  /**
   * The result of a call its tool's open circuit breaker refused: a
   * structured isError result with actionable details, so a model understands
   * the tool is temporarily unavailable and should not retry until the
   * cooldown expires.
   */
  private breakerOpenResult(
    toolName: string,
    serverId: string,
    error: CircuitBreakerOpenError,
    duration: number,
  ): ExternalMCPToolResult {
    return {
      success: false,
      error: error.message,
      data: {
        isError: true,
        content: [
          {
            type: "text" as const,
            text:
              `TOOL TEMPORARILY UNAVAILABLE: "${toolName}" has been disabled after ` +
              `${error.failureCount} failures. ` +
              `This is a circuit breaker protection — do NOT retry this tool. ` +
              `It will become available again after ${Math.ceil(error.retryAfterMs / 1000)} seconds ` +
              `(at ${error.retryAfter}). ` +
              `Instead, inform the user that the operation failed and suggest trying again later.`,
          },
        ],
      },
      duration,
      metadata: {
        toolName,
        serverId,
        timestamp: Date.now(),
        circuitBreaker: {
          state: error.breakerState,
          retryAfter: error.retryAfter,
          retryAfterMs: error.retryAfterMs,
          failureCount: error.failureCount,
        },
      },
    };
  }

  /**
   * Validate tool parameters
   */
  private validateToolParameters(
    toolInfo: ExternalMCPToolInfo,
    parameters: JsonObject,
  ): JsonObject {
    if (!toolInfo.inputSchema) {
      return parameters; // No schema to validate against
    }

    const schema = toolInfo.inputSchema;
    const properties =
      schema.properties && typeof schema.properties === "object"
        ? (schema.properties as Record<string, JsonObject>)
        : {};
    const requiredProps = Array.isArray(schema.required)
      ? (schema.required as unknown[]).filter(
          (r): r is string => typeof r === "string",
        )
      : [];
    // The thrown message is fed back to the MODEL as the tool result, so it
    // restates the full contract — a bare "missing X" made weaker models
    // guess again and burn another loop step per attempt.
    const contract = () =>
      Object.entries(properties)
        .map(
          ([key, prop]) =>
            `${key}${requiredProps.includes(key) ? "" : "?"}: ${
              (prop as { type?: string }).type ?? "any"
            }`,
        )
        .join(", ");

    // Basic validation - check required properties
    const missing = requiredProps.filter((prop) => !(prop in parameters));
    if (missing.length > 0) {
      throw new Error(
        `Missing required parameter${missing.length > 1 ? "s" : ""}: ${missing.join(", ")}. ` +
          `Expected arguments: { ${contract()} }; received keys: [${Object.keys(parameters).join(", ")}]`,
      );
    }

    // Type validation for properties — coerce recoverable mismatches first
    // (numeric strings, "true"/"false", JSON-encoded objects/arrays) so a
    // sloppy-but-unambiguous call executes instead of failing back to the
    // model. Only genuinely wrong types still throw.
    let coerced: JsonObject | undefined;
    for (const [propName, propSchema] of Object.entries(properties)) {
      if (propName in parameters) {
        const originalValue = parameters[propName];
        const coercedValue = coerceType(
          originalValue,
          propSchema as Record<string, unknown>,
        );
        if (coercedValue !== originalValue) {
          mcpLogger.debug(
            `[ToolDiscoveryService] Coerced parameter '${propName}' for tool '${toolInfo.name}': ${typeof originalValue} → ${typeof coercedValue}`,
          );
          coerced = coerced ?? { ...parameters };
          coerced[propName] = coercedValue as JsonValue;
        }
        this.validateParameterType(
          propName,
          (coerced ? coerced[propName] : originalValue) as JsonValue,
          propSchema as JsonObject,
        );
      }
    }
    return coerced ?? parameters;
  }

  /**
   * Validate parameter type
   */
  private validateParameterType(
    name: string,
    value: JsonValue,
    schema: JsonObject,
  ): void {
    if (!schema.type) {
      return; // No type constraint
    }

    const expectedType = schema.type as string;
    const actualType = typeof value;

    switch (expectedType) {
      case "string":
        if (actualType !== "string") {
          throw new Error(
            `Parameter '${name}' must be a string, got ${actualType}`,
          );
        }
        break;
      case "number":
        if (actualType !== "number") {
          throw new Error(
            `Parameter '${name}' must be a number, got ${actualType}`,
          );
        }
        break;
      case "integer":
        // coerceType treats "integer" as distinct from "number"; without
        // this case an uncoercible value ("3.7", "abc") passed through to
        // the MCP server unvalidated.
        if (actualType !== "number" || !Number.isInteger(value as number)) {
          throw new Error(
            `Parameter '${name}' must be an integer, got ${
              actualType === "number" ? String(value) : actualType
            }`,
          );
        }
        break;
      case "boolean":
        if (actualType !== "boolean") {
          throw new Error(
            `Parameter '${name}' must be a boolean, got ${actualType}`,
          );
        }
        break;
      case "array":
        if (!Array.isArray(value)) {
          throw new Error(
            `Parameter '${name}' must be an array, got ${actualType}`,
          );
        }
        break;
      case "object":
        if (actualType !== "object" || value === null || Array.isArray(value)) {
          throw new Error(
            `Parameter '${name}' must be an object, got ${actualType}`,
          );
        }
        break;
    }
  }

  /**
   * Validate tool output with enhanced type safety
   */
  private validateToolOutput(result: unknown): void {
    // GENERIC ERROR HANDLING FOR ALL MCP TOOLS
    // Different MCP servers return different error formats, so we should be permissive
    // and let the AI handle any response format instead of throwing errors

    // Only throw for truly invalid responses (null/undefined)
    if (isNullish(result)) {
      mcpLogger.debug(
        "[ToolDiscoveryService] Tool returned null/undefined, treating as empty response",
      );
      // Even null responses can be valid for some tools - don't throw
      return;
    }

    // Log what we received for debugging, but don't validate specific formats
    mcpLogger.debug("[ToolDiscoveryService] Tool response received", {
      type: typeof result,
      isArray: Array.isArray(result),
      isObject: isObject(result),
      hasKeys: isObject(result) ? Object.keys(result as object).length : 0,
      fullResponse: result, // Log the complete response, not a truncated sample
    });

    // COMPLETELY PERMISSIVE APPROACH:
    // - Any response format is valid (objects, strings, arrays, booleans, numbers)
    // - Even error responses are passed to the AI to handle
    // - The AI can interpret error messages and retry with different approaches
    // - This works with any MCP server regardless of their response format

    // No validation or throwing - let the AI handle everything
    return;
  }

  /**
   * Update tool statistics
   */
  private updateToolStats(
    toolKey: string,
    success: boolean,
    duration: number,
  ): void {
    const toolInfo = this.toolRegistry.get(toolKey);
    if (!toolInfo) {
      return;
    }

    toolInfo.stats.totalCalls++;
    toolInfo.lastCalled = new Date();
    toolInfo.stats.lastExecutionTime = duration;

    if (success) {
      toolInfo.stats.successfulCalls++;
    } else {
      toolInfo.stats.failedCalls++;
    }

    // Update average execution time
    const totalTime =
      toolInfo.stats.averageExecutionTime * (toolInfo.stats.totalCalls - 1) +
      duration;
    toolInfo.stats.averageExecutionTime = totalTime / toolInfo.stats.totalCalls;
  }

  /**
   * Get tool by name and server
   */
  getTool(toolName: string, serverId: string): ExternalMCPToolInfo | undefined {
    const toolKey = this.createToolKey(serverId, toolName);
    return this.toolRegistry.get(toolKey);
  }

  /**
   * Get all tools for a server
   */
  getServerTools(serverId: string): ExternalMCPToolInfo[] {
    const serverTools = this.serverToolStorage.get(serverId);
    if (serverTools) {
      return serverTools.map((tool) => ({
        name: tool.name,
        description: tool.description,
        serverId,
        inputSchema: tool.inputSchema as JsonObject,
        ...(tool.annotations ? { annotations: { ...tool.annotations } } : {}),
        isAvailable: true,
        stats: {
          totalCalls: 0,
          successfulCalls: 0,
          failedCalls: 0,
          averageExecutionTime: 0,
          lastExecutionTime: 0,
        },
      }));
    }

    // Fallback to legacy storage
    const tools: ExternalMCPToolInfo[] = [];
    const serverToolNames = this.serverTools.get(serverId);

    if (serverToolNames) {
      for (const toolName of serverToolNames) {
        const toolKey = this.createToolKey(serverId, toolName);
        const toolInfo = this.toolRegistry.get(toolKey);
        if (toolInfo) {
          tools.push(toolInfo);
        }
      }
    }

    return tools;
  }

  /**
   * Get all registered tools
   */
  getAllTools(): ExternalMCPToolInfo[] {
    const allTools: ExternalMCPToolInfo[] = [];

    // Add tools from server-based storage (preferred)
    for (const [serverId, serverTools] of this.serverToolStorage.entries()) {
      for (const tool of serverTools) {
        allTools.push({
          name: tool.name,
          description: tool.description,
          serverId,
          inputSchema: tool.inputSchema as JsonObject,
          ...(tool.annotations ? { annotations: { ...tool.annotations } } : {}),
          isAvailable: true,
          stats: {
            totalCalls: 0,
            successfulCalls: 0,
            failedCalls: 0,
            averageExecutionTime: 0,
            lastExecutionTime: 0,
          },
        });
      }
    }

    // Fallback to legacy storage for any tools not in server-based storage
    const legacyTools = Array.from(this.toolRegistry.values()).filter(
      (tool) =>
        !allTools.some(
          (t) => t.name === tool.name && t.serverId === tool.serverId,
        ),
    );

    return [...allTools, ...legacyTools];
  }

  /**
   * Clear tools for a server
   */
  clearServerTools(serverId: string): void {
    const serverTools = this.serverToolStorage.get(serverId);
    if (serverTools) {
      // Emit unregistered events for server-based tools
      for (const tool of serverTools) {
        this.emit("toolUnregistered", {
          serverId,
          toolName: tool.name,
          timestamp: new Date(),
        } satisfies ToolRegistryEvents["toolUnregistered"]);
      }
      this.serverToolStorage.delete(serverId);
    }

    // Legacy cleanup
    const serverToolNames = this.serverTools.get(serverId);
    if (serverToolNames) {
      for (const toolName of serverToolNames) {
        const toolKey = this.createToolKey(serverId, toolName);
        this.toolRegistry.delete(toolKey);

        // Emit tool unregistered event (only if not already emitted above)
        if (!serverTools || !serverTools.find((t) => t.name === toolName)) {
          this.emit("toolUnregistered", {
            serverId,
            toolName,
            timestamp: new Date(),
          } satisfies ToolRegistryEvents["toolUnregistered"]);
        }
      }

      this.serverTools.delete(serverId);
    }

    mcpLogger.debug(
      `[ToolDiscoveryService] Cleared tools for server: ${serverId}`,
    );
  }

  /**
   * Update tool availability
   */
  updateToolAvailability(
    toolName: string,
    serverId: string,
    isAvailable: boolean,
  ): void {
    const toolKey = this.createToolKey(serverId, toolName);
    const toolInfo = this.toolRegistry.get(toolKey);

    if (toolInfo) {
      toolInfo.isAvailable = isAvailable;
      mcpLogger.debug(
        `[ToolDiscoveryService] Updated availability for ${toolName}: ${isAvailable}`,
      );
    }
  }

  /**
   * Create tool key for registry
   */
  private createToolKey(serverId: string, toolName: string): string {
    return `${serverId}:${toolName}`;
  }

  /**
   * Race an operation against a timeout, clearing the timer on either
   * outcome. A bare `Promise.race([operation, timeoutPromise])` leaves the
   * timeout's `setTimeout` handle ref'd and pending until it fires even
   * after `operation` already won the race — on the (common) success path
   * that stray timer holds the event loop open for the full timeout
   * duration for no reason.
   */
  private async raceWithTimeout<T>(
    operation: Promise<T>,
    timeout: number,
    message: string,
  ): Promise<T> {
    let timeoutId: NodeJS.Timeout | undefined;
    const timeoutPromise = new Promise<never>((_, reject) => {
      timeoutId = setTimeout(() => {
        reject(new Error(message));
      }, timeout);
    });
    try {
      return await Promise.race([operation, timeoutPromise]);
    } finally {
      clearTimeout(timeoutId);
    }
  }

  /**
   * Destroy the tool discovery service and clean up all resources
   * This method should be called when the service is no longer needed
   * to prevent memory leaks from accumulated event listeners
   *
   * @example
   * ```typescript
   * const service = new ToolDiscoveryService();
   * // ... use the service ...
   * service.destroy(); // Clean up when done
   * ```
   */
  destroy(): void {
    mcpLogger.debug("[ToolDiscoveryService] Starting cleanup...");

    // Clear all event listeners to prevent memory leaks
    this.removeAllListeners();

    // Clear all internal data structures
    this.serverToolStorage.clear();
    this.toolRegistry.clear();
    this.serverTools.clear();
    this.discoveryInProgress.clear();

    mcpLogger.debug("[ToolDiscoveryService] Destroyed and cleaned up");
  }

  /**
   * Reset statistics for all tools
   * This clears execution counts, timing data, and other statistics
   * while preserving the tool registrations themselves
   */
  resetStatistics(): void {
    for (const toolInfo of this.toolRegistry.values()) {
      toolInfo.stats = {
        totalCalls: 0,
        successfulCalls: 0,
        failedCalls: 0,
        averageExecutionTime: 0,
        lastExecutionTime: 0,
      };
      toolInfo.lastCalled = undefined;
    }
    mcpLogger.debug("[ToolDiscoveryService] Statistics reset for all tools");
  }

  /**
   * Get the count of active event listeners
   * Useful for monitoring potential memory leaks
   */
  getListenerCount(): number {
    const events = [
      "discoveryCompleted",
      "discoveryFailed",
      "toolRegistered",
      "toolUnregistered",
    ];
    let total = 0;
    for (const event of events) {
      total += this.listenerCount(event);
    }
    return total;
  }

  /**
   * Get discovery statistics
   */
  getStatistics(): {
    totalTools: number;
    availableTools: number;
    unavailableTools: number;
    totalServers: number;
    toolsByServer: Record<string, number>;
    toolsByCategory: Record<string, number>;
  } {
    const toolsByServer: Record<string, number> = {};
    const toolsByCategory: Record<string, number> = {};
    let availableTools = 0;
    let unavailableTools = 0;

    for (const toolInfo of this.toolRegistry.values()) {
      // Count by server
      toolsByServer[toolInfo.serverId] =
        (toolsByServer[toolInfo.serverId] || 0) + 1;

      // Count by category
      const category =
        typeof toolInfo.metadata?.category === "string"
          ? toolInfo.metadata.category
          : "unknown";
      toolsByCategory[category] = (toolsByCategory[category] || 0) + 1;

      // Count availability
      if (toolInfo.isAvailable) {
        availableTools++;
      } else {
        unavailableTools++;
      }
    }

    return {
      totalTools: this.toolRegistry.size,
      availableTools,
      unavailableTools,
      totalServers: this.serverTools.size,
      toolsByServer,
      toolsByCategory,
    };
  }
}
