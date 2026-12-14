/**
 * Type definitions for NeuroLink tool system, including parameter schemas,
 * argument patterns, execution metadata, context, and result types.
 */

import { z } from "zod";
import type {
  ErrorInfo,
  JsonObject,
  JsonValue,
  Result,
  UnknownRecord,
} from "./common.js";
import type {
  StandardRecord,
  StringArray,
  ZodUnknownSchema,
} from "./aliases.js";
import type { ValidationError } from "../utils/parameterValidation.js";
import type { MCPToolAnnotations } from "./mcp.js";
import type { Logger } from "./utilities.js";
import type { HITLExecutionState } from "./hitl.js";

// Tool + schema primitives. Declared locally in ./aiCompat.js; this file stays
// the public path for them so the barrel keeps exporting exactly one binding
// per name (two `export *` sources for the same name silently drop it).
import type { Tool } from "./aiCompat.js";
export type {
  Tool,
  ToolSet,
  ToolChoice,
  ToolExecuteFunction,
  ToolApprovalRequest,
  ToolApprovalResponse,
  InferToolInput,
  InferToolOutput,
  Schema,
  FlexibleSchema,
  InferSchema,
} from "./aiCompat.js";

/**
 * Commonly used Zod schema type aliases for cleaner type declarations
 */
export type { ZodUnknownSchema, ZodToJsonSchemaInput } from "./aliases.js";
export type ZodAnySchema = z.ZodSchema<unknown>;
export type ZodObjectSchema = z.ZodObject<z.ZodRawShape>;
export type ZodStringSchema = z.ZodString;

/**
 * Tool parameter schema types
 */
export type ToolParameterSchema = ZodUnknownSchema | Record<string, JsonValue>;

/**
 * Standard tool input parameters
 */
export type BaseToolArgs = {
  [key: string]: JsonValue | undefined;
};

/**
 * Tool execution arguments with specific common patterns
 */
export type ToolArgs = BaseToolArgs & {
  // Common parameter patterns
  input?: JsonValue;
  data?: JsonValue;
  options?: JsonValue;
};

/**
 * Generic execution context for MCP operations
 * Moved from src/lib/mcp/contracts/mcpContract.ts
 */
export type ExecutionContext<T = StandardRecord> = {
  // Core identifiers (optional)
  sessionId?: string; // Session/request identifier
  userId?: string; // User identifier

  // Generic extensibility (industry standard)
  config?: T; // Generic configuration payload
  metadata?: StandardRecord; // Flexible metadata

  // Performance & resilience (standard patterns)
  cacheOptions?: CacheOptions;
  fallbackOptions?: FallbackOptions;
  timeoutMs?: number;
  maxRetries?: number;
  startTime?: number;
  hitlState?: HITLExecutionState;
  /** The caller's cancellation signal (`executeTool`'s `abortSignal` option) */
  abortSignal?: AbortSignal;
};

/**
 * Cache configuration options
 * Moved from src/lib/mcp/contracts/mcpContract.ts
 */
export type CacheOptions = {
  enabled?: boolean;
  ttlMs?: number; // Time to live (milliseconds)
  strategy?: "memory" | "writeThrough" | "cacheAside";
};

/**
 * Fallback configuration options
 * Moved from src/lib/mcp/contracts/mcpContract.ts
 */
export type FallbackOptions = {
  enabled?: boolean;
  maxAttempts?: number;
  delayMs?: number;
  circuitBreaker?: boolean;
};

/**
 * Tool information with extensibility
 * Moved from src/lib/mcp/contracts/mcpContract.ts
 */
export type ToolInfo = {
  name: string;
  description?: string;
  category?: string;
  serverId?: string;
  inputSchema?: StandardRecord;
  outputSchema?: StandardRecord;
  /** MCP tool annotations (safety hints, metadata). Auto-inferred when mcp.annotations.autoInfer is enabled. */
  annotations?: MCPToolAnnotations;
  /** Per-tool timeout in milliseconds, set at registration time */
  timeoutMs?: number;
  maxRetries?: number;
  /**
   * Ceiling on the WHOLE execution — every attempt plus the delays between
   * them. Declared explicitly rather than left to the index signature below,
   * which would type it `unknown` and silently defeat the default.
   */
  totalTimeoutMs?: number;
  [key: string]: unknown; // Generic extensibility
};

/**
 * Tool Implementation type for MCP tool registry
 * Extracted from toolRegistry.ts for centralized type management
 */
export type ToolImplementation = {
  execute: (
    params: unknown,
    context?: ExecutionContext,
  ) => Promise<unknown> | unknown;
  description?: string;
  inputSchema?: unknown;
  outputSchema?: unknown;
  category?: string;
  permissions?: string[];
  /** Per-tool timeout in milliseconds, set at registration time */
  timeoutMs?: number;
  maxRetries?: number;
  /**
   * Ceiling on the WHOLE execution — every attempt plus the delays between
   * them — in milliseconds. `timeoutMs` bounds one attempt; without this, a
   * tool that reliably hangs burns `timeoutMs * (maxRetries + 1)`.
   * Defaults to exactly that product, so behaviour is unchanged unless set.
   */
  totalTimeoutMs?: number;
};

/**
 * Tool execution options for enhanced control
 * Extracted from toolRegistry.ts for centralized type management
 */
export type ToolExecutionOptions = {
  /**
   * Caller-specified execution timeout in milliseconds.
   * Used by executeTool() callers to override the default timeout for a
   * single invocation. Takes precedence over `timeoutMs` when both are set.
   */
  timeout?: number;
  retries?: number;
  context?: unknown;
  preferredSource?: string;
  fallbackEnabled?: boolean;
  validateBeforeExecution?: boolean;
  /**
   * Per-tool timeout in milliseconds, copied from ToolInfo at registration
   * time. Acts as the tool-level default; overridden by `timeout` when the
   * caller supplies an explicit value.
   * @deprecated Prefer using `timeout` for caller-specified overrides.
   *             This field exists for internal forwarding from ToolInfo and
   *             may be consolidated in a future release.
   */
  timeoutMs?: number;
  maxRetries?: number;
  /**
   * Ceiling on the WHOLE execution — every attempt plus the delays between
   * them. `timeout` bounds one attempt. Defaults to
   * `timeout * (maxRetries + 1)`, which is what the retry loop already spent,
   * so supplying nothing changes nothing.
   */
  totalTimeoutMs?: number;
};

/**
 * Options for tool registration via registerTool()
 *
 * These options configure per-tool execution behavior. When not provided,
 * `executeTool` uses the SDK's defaults: a 120 s timeout per attempt and 3
 * retries (up to 4 attempts), 1 s apart. A per-call `executeTool` option
 * overrides the registered value.
 *
 * @example
 * // Register with custom timeout and no retries
 * sdk.registerTool("myTool", tool, { timeout: 5000, maxRetries: 0 });
 *
 * // Register with the defaults
 * sdk.registerTool("myTool", tool);
 */
export type ToolRegistrationOptions = {
  /** Timeout for one attempt, in milliseconds. Only applied when explicitly
   *  set. When omitted, the SDK's default (120 s) is used. */
  timeout?: number;
  /** Maximum retries after a failed attempt. Only applied when explicitly set.
   *  When omitted, the SDK's default (3 retries, so up to 4 attempts) is used.
   *  Set to 0 to disable retries for this tool, as you should for a tool
   *  whose effect must not happen twice. */
  maxRetries?: number;
  /** Ceiling on the whole execution across every attempt and the delays
   *  between them. When omitted,
   *  `timeout * (maxRetries + 1) + retryDelayMs * maxRetries` is used, the
   *  retry delay being 1 s unless the call sets `retryDelayMs`. */
  totalTimeoutMs?: number;
  /**
   * Whether this tool's result may be served from the tool-result cache
   * (default true).
   *
   * Set to `false` for a tool whose result is NOT a function of its arguments
   * — anything reading or mutating live state. The cache is keyed by tool name
   * plus arguments, so a stateful tool called twice with the same arguments
   * replays its first answer for the whole TTL: a checklist that never updates,
   * a queue that hands out the same item twice.
   */
  cacheable?: boolean;
};

/**
 * Tool execution result
 * Moved from src/lib/mcp/contracts/mcpContract.ts
 */
export type ToolExecutionResult<T = unknown> = {
  result: T;
  context?: ExecutionContext; // Updated context after execution
  performance?: {
    duration: number;
    tokensUsed?: number;
    cost?: number;
  };
  validation?: ValidationResult; // Runtime validation results
  cached?: boolean; // Whether result came from cache
  fallback?: boolean; // Whether result came from fallback
};

/**
 * Validation result for runtime checks
 * Moved from src/lib/mcp/contracts/mcpContract.ts
 */
export type ValidationResult = {
  valid: boolean;
  missing: string[];
  warnings: string[];
  recommendations: string[];
};

/**
 * Tool execution metadata
 */
export type ToolExecutionMetadata = {
  requestId?: string;
  startTime?: number;
  version?: string;
  [key: string]: JsonValue | undefined;
};

/**
 * Pauses the deadlines a model loop put around one tool call, for as long as
 * the call waits for something outside the tool (a human confirmation).
 * Returns the function that resumes them with the time that was left.
 */
export type PauseDeadline = () => () => void;

/**
 * A deadline that can be paused (`pause()` returns the resume function) and
 * ended for good (`clear()`: a later resume re-arms nothing and the deadline
 * never fires).
 */
export type PausableDeadline = {
  pause: PauseDeadline;
  clear: () => void;
};

/**
 * Tool execution context
 */
export type ToolContext = {
  sessionId?: string;
  userId?: string;
  aiProvider?: string;
  metadata?: ToolExecutionMetadata;
  /** The loop's signal for this call (its turn abort or per-tool deadline) */
  abortSignal?: AbortSignal;
  /** Pauses the loop's deadlines for this call while it waits for a human */
  pauseDeadline?: PauseDeadline;
};

/**
 * SDK-specific tool context with additional fields for SDK usage
 * Extends the base ToolContext with session management, provider info, and logging
 */
export type SDKToolContext = ToolContext & {
  /**
   * Current session ID (required for SDK context)
   */
  sessionId: string;

  /**
   * AI provider being used
   */
  provider?: string;

  /**
   * Model being used
   */
  model?: string;

  /**
   * Call another tool
   */
  callTool?: (name: string, params: ToolArgs) => Promise<ToolResult>;

  /**
   * Logger instance
   */
  logger: Logger;
};

/**
 * Tool execution result metadata
 */
export type ToolResultMetadata = {
  toolName?: string;
  executionTime?: number;
  timestamp?: number;
  source?: string;
  version?: string;
  serverId?: string;
  sessionId?: string;
  blocked?: boolean;
  [key: string]: JsonValue | undefined;
};

/**
 * Tool result usage information
 */
export type ToolResultUsage = {
  executionTime?: number;
  tokensUsed?: number;
  cost?: number;
  [key: string]: JsonValue | undefined;
};

/**
 * Tool execution result
 */
export type ToolResult<T = JsonValue | unknown> = Result<
  T,
  ErrorInfo | string
> & {
  success: boolean;
  data?: T | null;
  error?: ErrorInfo | string;
  usage?: ToolResultUsage;
  metadata?: ToolResultMetadata;
};

/**
 * Tool metadata for registration
 */
export type ToolMetadata = {
  category?: string;
  version?: string;
  author?: string;
  tags?: string[];
  documentation?: string;
  [key: string]: JsonValue | undefined;
};

/**
 * Tool call object type for type-safe access to tool call properties
 */
export type ToolCallObject = UnknownRecord & {
  toolName?: string;
  name?: string;
  toolCallId?: string;
  id?: string;
  args?: UnknownRecord;
  arguments?: UnknownRecord;
};

/**
 * Tool execution context for tracking
 */
export type ToolExecutionContext = {
  executionId: string;
  tool: string;
  startTime: number;
  endTime?: number;
  result?: unknown;
  error?: string;
  metadata?: JsonObject;
};

/**
 * NeuroLink Native Event System Types
 */

/**
 * Tool execution event for real-time streaming
 */
export type ToolExecutionEvent = {
  type: "tool:start" | "tool:end";
  tool: string;
  /** Compatibility alias for older consumers that expect `toolName`. */
  toolName?: string;
  input?: unknown;
  result?: unknown;
  error?: string;
  timestamp: number;
  duration?: number;
  executionId: string;
};

/**
 * Payload emitted for tool:start and tool:end events.
 * Always includes both `tool` and `toolName` for backward compatibility.
 */
export type ToolEventPayload = {
  tool: string;
  toolName: string;
  input?: unknown;
  result?: unknown;
  error?: string;
  success?: boolean;
  responseTime?: number;
  timestamp?: number;
  duration?: number;
  executionId?: string;
  /** The model's tool-call id when the loop supplied one, for pairing start/end. */
  toolCallId?: string;
  /**
   * The `context.sessionId` of the generate() or stream() turn that ran the
   * tool. Absent when the turn has no session id, or the tool ran outside one.
   */
  sessionId?: string;
};

/**
 * Tool execution summary for completed executions
 */
export type ToolExecutionSummary = {
  tool: string;
  startTime: number;
  endTime: number;
  duration: number;
  success: boolean;
  result?: unknown;
  error?: string;
  executionId: string;
  metadata?: {
    serverId?: string;
    toolCategory?: "direct" | "custom" | "mcp";
    isExternal?: boolean;
  };
};

/**
 * Tool definition type
 */
export type ToolDefinition<TArgs = ToolArgs, TResult = JsonValue> = {
  description: string;
  parameters?: ToolParameterSchema;
  metadata?: ToolMetadata;
  execute: (
    params: TArgs,
    context?: ToolContext,
  ) => Promise<ToolResult<TResult>> | ToolResult<TResult>;
};

/**
 * Simple tool type (for SDK)
 */
export type SimpleTool<TArgs = ToolArgs, TResult = JsonValue> = {
  description: string;
  parameters?: ZodUnknownSchema;
  metadata?: ToolMetadata;
  execute: (params: TArgs, context?: ToolContext) => Promise<TResult>;
};

/**
 * Simple tool type accepted by the SDK registerTool() helper. Uses
 * SDKToolContext (richer tool context with request metadata).
 */
export type SdkSimpleTool<TArgs = ToolArgs, TResult = JsonValue> = Omit<
  SimpleTool<TArgs, TResult>,
  "execute"
> & {
  description: string;
  parameters?: ZodUnknownSchema;
  execute: (params: TArgs, context?: SDKToolContext) => Promise<TResult>;
  metadata?: {
    category?: string;
    version?: string;
    author?: string;
    tags?: string[];
    documentation?: string;
    [key: string]: JsonValue | undefined;
  };
};

// =============================================================================
// DIRECT TOOLS CATEGORIES (from agent/directTools.ts)
// =============================================================================

/** Arguments of the built-in analyzeCSV tool, after schema defaults. */
export type AnalyzeCsvToolArgs = {
  filePath: string;
  operation:
    | "count_by_column"
    | "sum_by_column"
    | "average_by_column"
    | "min_max_by_column"
    | "describe";
  column: string;
  maxRows?: number;
};

/** Subset of directAgentTools exposing only the "basic" category. */
export type BasicToolsMap = {
  getCurrentTime: Tool;
  calculateMath: Tool;
};

/** Subset of directAgentTools exposing only the "filesystem" category. */
export type FilesystemToolsMap = {
  readFile: Tool;
  listDirectory: Tool;
  writeFile: Tool;
};

/** Subset of directAgentTools exposing the "utility" category. */
export type UtilityToolsMap = {
  getCurrentTime: Tool;
  calculateMath: Tool;
  listDirectory: Tool;
};

/** Full directAgentTools map, with the opt-in bashTool appended. */
export type AllToolsMap = {
  getCurrentTime: Tool;
  calculateMath: Tool;
  readFile: Tool;
  listDirectory: Tool;
  writeFile: Tool;
  executeBashCommand?: Tool;
};

/**
 * Outcome of evaluating a `calculateMath` expression with the built-in
 * arithmetic parser (no dynamic code). A result that is not a finite number
 * is reported as an error rather than as `Infinity`/`NaN`.
 */
export type ArithmeticEvaluation =
  | { ok: true; value: number }
  | { ok: false; error: string };

/** One lexical token of a `calculateMath` expression (`at` is its offset). */
export type ArithmeticToken =
  | { kind: "number"; value: number; at: number }
  | { kind: "identifier"; name: string; at: number }
  | { kind: "operator"; value: "+" | "-" | "*" | "/" | "%" | "**"; at: number }
  | { kind: "paren"; value: "(" | ")"; at: number }
  | { kind: "comma"; at: number }
  | { kind: "end"; at: number };

/** A JSON Schema node as the JSON-Schema-to-Zod converter walks it. */
export type SchemaConversionNode = Record<string, unknown>;

/** State threaded through one JSON-Schema-to-Zod conversion. */
export type SchemaConversionContext = {
  /** The document root, for resolving local `$ref`s. */
  root: SchemaConversionNode;
  /** `$ref` targets on the current path, so a self-referential schema terminates. */
  refStack: Set<string>;
  /** Called for each `pattern` the converter refused to compile. */
  onRegexDrop: (drop: SchemaRegexDrop) => void;
};

/**
 * One regular expression removed from a JSON Schema before the schema is
 * compiled, because `vetRegexPattern` judged it able to stall the process.
 * `path` is the JSON-pointer-like location of the keyword (`properties/name/pattern`).
 */
export type SchemaRegexDrop = {
  path: string;
  pattern: string;
  reason: string;
};

/**
 * Tool registry entry
 */
export type ToolRegistryEntry = {
  name: string;
  description: string;
  serverId?: string;
  isImplemented?: boolean;
  parameters?: ToolParameterSchema;
  execute?: ToolDefinition["execute"];
};

/**
 * Tool execution information
 */
export type ToolExecution = {
  toolName: string;
  params: ToolArgs;
  result: ToolResult;
  executionTime: number;
  timestamp: number;
};

/**
 * Pending tool execution type for Redis memory manager
 * Temporary storage for tool execution data to avoid race conditions
 */
export type PendingToolExecution = {
  toolCalls: Array<{
    toolCallId?: string;
    toolName?: string;
    args?: Record<string, unknown>;
    timestamp?: Date;
    thoughtSignature?: string;
    stepIndex?: number;
    [key: string]: unknown;
  }>;
  toolResults: Array<{
    toolCallId?: string;
    toolName?: string;
    output?: unknown;
    result?: unknown;
    error?: string;
    timestamp?: Date;
    stepIndex?: number;
    [key: string]: unknown;
  }>;
  timestamp: number;
};

/**
 * Available tool information
 */
export type AvailableTool = {
  name: string;
  description: string;
  serverId?: string;
  toolName?: string;
  parameters?: ToolParameterSchema;
};

/**
 * Tool validation options
 */
export type ToolValidationOptions = {
  customValidator?: (
    toolName: string,
    params: ToolArgs,
  ) => boolean | Promise<boolean>;
  validateSchema?: boolean;
  allowUnknownProperties?: boolean;
};

/**
 * Tool call information (for AI SDK integration)
 */
export type ToolCall = {
  toolName: string;
  parameters: ToolArgs;
  id?: string;
};

/**
 * AI SDK Tool Call format (from Vercel AI SDK)
 */
export type AiSdkToolCall = {
  type: "tool-call";
  toolCallId: string;
  toolName: string;
  params: ToolArgs;
};

/**
 * Tool call result (for AI SDK integration)
 */
export type ToolCallResult = {
  id?: string;
  result: ToolResult;
  formattedForAI: string;
};

/**
 * Result of a validation operation
 * Contains validation status, errors, warnings, and suggestions for improvement
 */
export type EnhancedValidationResult = {
  /** Whether the validation passed without errors */
  isValid: boolean;
  /** Array of validation errors that must be fixed */
  errors: ValidationError[];
  /** Array of warning messages that should be addressed */
  warnings: string[];
  /** Array of suggestions to improve the validated object */
  suggestions: StringArray;
};

/**
 * Type guard for tool result
 */
export function isToolResult(value: unknown): value is ToolResult {
  return (
    typeof value === "object" &&
    value !== null &&
    "success" in value &&
    typeof (value as ToolResult).success === "boolean"
  );
}

/**
 * Type guard for tool definition
 */
export function isToolDefinition(value: unknown): value is ToolDefinition {
  return (
    typeof value === "object" &&
    value !== null &&
    "description" in value &&
    "execute" in value &&
    typeof (value as ToolDefinition).description === "string" &&
    typeof (value as ToolDefinition).execute === "function"
  );
}

/**
 * Result shape returned by the built-in `bashTool` execute function in
 * `src/lib/agent/directTools.ts`. Centralised here per CLAUDE.md rule 2
 * so callers (incl. the mcp-bash test suite) don't need to declare a
 * local re-shaping of the runtime contract.
 */
export type BashToolResult = {
  success: boolean;
  code: number;
  stdout: string;
  stderr: string;
  error?: string;
};

/**
 * Own property stamped on a tool object whose `execute` already emits one
 * `tool:start` / `tool:end` pair per execution. It lives on the OBJECT, not
 * the function: later layers (the execution recorder, discovery) replace
 * `execute` via `{ ...tool, execute }`, which drops a function-identity check
 * but carries a symbol-keyed own property along.
 */
export const TOOL_EVENTS_WRAPPED: unique symbol = Symbol.for(
  "neurolink.toolEventsWrapped",
);

/** A `Tool` that may carry the {@link TOOL_EVENTS_WRAPPED} marker. */
export type EventWrappedTool = Tool & { [TOOL_EVENTS_WRAPPED]?: true };
