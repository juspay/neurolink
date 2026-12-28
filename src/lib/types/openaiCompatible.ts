import type { DeferredUsage } from "./common.js";
import type { JSONSchema7, MiddlewareReplayRecord } from "./middleware.js";
import type {
  LanguageModelV3,
  LanguageModelV3CallOptions,
} from "./middleware.js";
import type { StreamOptions } from "./stream.js";
import type { Tool } from "./tools.js";
import type { StepResult } from "./providers.js";

export type OpenAICompatChatRole = "system" | "user" | "assistant" | "tool";

export type OpenAICompatTextContent = {
  type: "text";
  text: string;
};

export type OpenAICompatImageURLContent = {
  type: "image_url";
  image_url: { url: string; detail?: "auto" | "low" | "high" };
};

export type OpenAICompatMessageContent =
  | OpenAICompatTextContent
  | OpenAICompatImageURLContent;

export type OpenAICompatToolCallWire = {
  id: string;
  type: "function";
  function: {
    name: string;
    arguments: string;
  };
};

export type OpenAICompatChatMessage =
  | { role: "system"; content: string | OpenAICompatMessageContent[] }
  | { role: "user"; content: string | OpenAICompatMessageContent[] }
  | {
      role: "assistant";
      content?: string | OpenAICompatMessageContent[] | null;
      tool_calls?: OpenAICompatToolCallWire[];
      /** The turn's reasoning, sent back only where the catalog opts in
       *  (DeepSeek's replayReasoningContent quirk). */
      reasoning_content?: string;
    }
  | {
      role: "tool";
      content: string;
      tool_call_id: string;
    };

export type OpenAICompatChatTool = {
  type: "function";
  function: {
    name: string;
    description?: string;
    parameters: JSONSchema7;
    strict?: boolean;
  };
};

export type OpenAICompatToolChoiceWire =
  | "auto"
  | "none"
  | "required"
  | { type: "function"; function: { name: string } };

export type OpenAICompatResponseFormat =
  | { type: "text" }
  | { type: "json_object" }
  | {
      type: "json_schema";
      json_schema: {
        name: string;
        schema: JSONSchema7;
        description?: string;
        strict?: boolean;
      };
    };

export type OpenAICompatChatRequest = {
  model: string;
  messages: OpenAICompatChatMessage[];
  stream?: boolean;
  stream_options?: { include_usage?: boolean };
  max_tokens?: number;
  max_completion_tokens?: number;
  temperature?: number;
  top_p?: number;
  presence_penalty?: number;
  frequency_penalty?: number;
  seed?: number;
  stop?: string[];
  tools?: OpenAICompatChatTool[];
  tool_choice?: OpenAICompatToolChoiceWire;
  response_format?: OpenAICompatResponseFormat;
  parallel_tool_calls?: boolean;
  user?: string;
  reasoning_effort?: string;
};

export type OpenAICompatUsage = {
  prompt_tokens?: number;
  completion_tokens?: number;
  total_tokens?: number;
  prompt_tokens_details?: {
    cached_tokens?: number;
  };
  completion_tokens_details?: {
    reasoning_tokens?: number;
  };
};

export type OpenAICompatChatChoiceMessage = {
  role: "assistant";
  content?: string | null;
  tool_calls?: OpenAICompatToolCallWire[];
  refusal?: string | null;
  // Reasoner-model output. DeepSeek (deepseek-reasoner/R1) and NVIDIA NIM
  // emit `reasoning_content`; some gateways (xAI, OpenRouter-normalized)
  // emit `reasoning` instead. Both are optional extensions to the OpenAI
  // shape — absent on non-reasoning models.
  reasoning_content?: string | null;
  reasoning?: string | null;
};

export type OpenAICompatChatChoice = {
  index: number;
  message: OpenAICompatChatChoiceMessage;
  finish_reason:
    | "stop"
    | "length"
    | "tool_calls"
    | "function_call"
    | "content_filter"
    | null;
};

export type OpenAICompatChatResponse = {
  id?: string;
  object?: string;
  created?: number;
  model?: string;
  choices: OpenAICompatChatChoice[];
  usage?: OpenAICompatUsage;
  system_fingerprint?: string;
};

/**
 * A non-streaming Chat Completions body as received. Some gateways answer
 * HTTP 200 with an error envelope, with or without `choices`, so both are
 * optional here. Only `readJsonStep` checks `error` before reading `choices`.
 */
export type OpenAICompatChatResponseBody = Omit<
  OpenAICompatChatResponse,
  "choices"
> & {
  choices?: OpenAICompatChatChoice[];
  error?: {
    message?: string;
    type?: string;
    code?: string | number;
  };
};

export type OpenAICompatStreamDelta = {
  role?: OpenAICompatChatRole;
  content?: string | null;
  tool_calls?: Array<{
    // Absent on Gemini's OpenAI-compatible endpoint.
    index?: number;
    id?: string;
    type?: "function";
    function?: {
      name?: string;
      arguments?: string;
    };
  }>;
  refusal?: string | null;
  // Streaming reasoner-model deltas (see OpenAICompatChatChoiceMessage).
  reasoning_content?: string | null;
  reasoning?: string | null;
};

export type OpenAICompatStreamChunkChoice = {
  index: number;
  delta: OpenAICompatStreamDelta;
  finish_reason:
    | "stop"
    | "length"
    | "tool_calls"
    | "function_call"
    | "content_filter"
    // Some gateways end a failed stream with this value. It is never a
    // successful completion; parseSSEStream turns it into an error.
    | "error"
    | null;
};

export type OpenAICompatChatStreamChunk = {
  id?: string;
  object?: string;
  created?: number;
  model?: string;
  choices: OpenAICompatStreamChunkChoice[];
  // Mid-stream error frame (`data: {"error": ...}`), sent instead of a
  // normal chunk when the upstream fails after the response has begun.
  error?: {
    message?: string;
    type?: string;
    code?: string | number;
  };

  usage?: OpenAICompatUsage;
};

export type OpenAICompatErrorMessage = string | ReadonlyArray<{ msg?: string }>;

export type OpenAICompatErrorBody = {
  error?: {
    message?: OpenAICompatErrorMessage;
    type?: string;
    code?: string | number;
    param?: string | null;
  };
  detail?: string;
};

export type OpenAICompatConfig = {
  provider: string;
  modelId: string;
  baseURL: string;
  apiKey?: string;
  headers?: Record<string, string> | (() => Record<string, string>);
  fetch?: typeof globalThis.fetch;
};

export type OpenAICompatToolWarning = NonNullable<
  Awaited<ReturnType<LanguageModelV3["doGenerate"]>>["warnings"]
>[number];

export type OpenAICompatV3Content = Awaited<
  ReturnType<LanguageModelV3["doGenerate"]>
>["content"][number];

export type OpenAICompatV3FinishReason = Awaited<
  ReturnType<LanguageModelV3["doGenerate"]>
>["finishReason"];

export type OpenAICompatV3Usage = Awaited<
  ReturnType<LanguageModelV3["doGenerate"]>
>["usage"];

export type OpenAICompatV3StreamPart =
  Awaited<
    ReturnType<LanguageModelV3["doStream"]>
  >["stream"] extends ReadableStream<infer P>
    ? P
    : never;

export type OpenAICompatV3CallTools = NonNullable<
  LanguageModelV3CallOptions["tools"]
>;
export type OpenAICompatV3CallToolChoice = NonNullable<
  LanguageModelV3CallOptions["toolChoice"]
>;

export type OpenAICompatUserOrAssistantPart =
  | { type: "text"; text: string }
  | {
      type: "file";
      mediaType: string;
      data: Uint8Array | string | URL;
      filename?: string;
    };

// Internal helpers used inside src/lib/providers/openaiCompatible.ts. Kept
// here to satisfy the no-local-type-alias rule.

export type OpenAICompatMessage = {
  role: "system" | "user" | "assistant" | "tool";
  content: unknown;
  toolCallId?: string;
  toolName?: string;
};

export type OpenAICompatSSEResult = {
  text: string;
  /** Accumulated reasoner-model output (`reasoning_content` / `reasoning` deltas). */
  reasoning: string;
  toolCalls: Map<number, { id: string; name: string; argsBuffered: string }>;
  finishReason:
    | "stop"
    | "length"
    | "tool_calls"
    | "function_call"
    | "content_filter"
    | null;
  usage?: OpenAICompatUsage;
  /** Response id from the first stream chunk that carried one. */
  id?: string;
  /** Served model from the first stream chunk that carried one. */
  model?: string;
  /**
   * The step's text as the caller received it, when model middleware
   * forwarded something other than the provider's `text` (a redaction in
   * `wrapStream`). The turn's answer is this text; the loop's own decisions
   * still read the provider's `text`.
   */
  deliveredText?: string;
  /**
   * The step's reasoning as a generate() middleware returned it, when that
   * differs from the provider's `reasoning`. An empty string is a removal.
   * The next request replays this reasoning, not the provider's.
   */
  deliveredReasoning?: string;
  /**
   * Usage of requests a middleware made on the way (a `doGenerate` awaited in
   * `wrapStream`), already inside `usage`; the loop adds it to the provider
   * requests it counted itself.
   */
  auxiliaryUsage?: OpenAICompatUsage;
  /** The request body the step sent, for generate() middleware; never streamed. */
  requestBody?: Record<string, unknown>;
  /**
   * The body as it went out when the wire form differs from `requestBody` (a
   * /responses request); generate() middleware is shown this one.
   */
  wireRequestBody?: Record<string, unknown>;
  /** The JSON-wire response body, for generate() middleware; never streamed. */
  responseBody?: unknown;
  /** The `response_format` the request that produced this reply carried. */
  requestFormat?: OpenAICompatResponseFormat;
  /** Whether the request that produced this reply declared any tool. */
  requestHadTools?: boolean;
  /** Responses API only: what the next request must send back for this turn. */
  responsesTurn?: OpenAIResponsesTurn;
  /**
   * With model middleware: what the request that produced this reply sent in
   * place of the loop's own, for the next step's context guard.
   */
  sentOverrides?: OpenAICompatSentOverrides;
};

// Reasoning deltas ride alongside an always-present (empty) `content` string
// so every existing `chunk.content` consumer stays type- and crash-safe;
// reasoning-aware consumers read `chunk.reasoning`. Stream completion used to
// be signaled in-band via a `{done: true}` member of this union; that is now
// carried out-of-band by `StreamChannel.close()` (see streamChannel.ts).
export type OpenAICompatStreamChunk = { content: string; reasoning?: string };

// Per-execution tool record kept internally during the streaming multi-step
// loop. Public shape lives in `ToolExecutionSummary` (src/lib/types/tools.ts).
export type ToolExecutionSummaryInternal = {
  toolCallId: string;
  toolName: string;
  input: unknown;
  output?: unknown;
  error?: string;
  startTime: Date;
  endTime: Date;
  /** Zero-based loop step that ran this tool, when the loop tracks one. */
  stepIndex?: number;
  /**
   * Set when the tool was declared without `execute`, so the caller runs it:
   * the model's arguments text.
   */
  callerArguments?: string;
};

// Arguments bundle for OpenAICompatibleProvider.runStreamLoop. Kept here per
// the no-local-type-alias rule.
/**
 * How one step of the Chat Completions stream engine reaches the provider.
 * stream() never sets it (SSE). generate() answered through the engine sets it
 * to keep its wire: JSON unless the provider opts into SSE
 * (useStreamingWireForGenerate), with the same per-step timeout and one-shot
 * JSON retry when a backend rejects `stream` itself.
 */
export type StepWire = {
  mode: "sse" | "json";
  /** On a 400 that names `stream`, retry this step once on the JSON wire. */
  fallbackToJsonOnStreamRejection?: boolean;
  /** Per-step budget: an idle timer, plus a never-reset ceiling on SSE. */
  stepTimeoutMs?: number;
  /** The provider's own budget, which a middleware that clears the caller's falls back to. */
  defaultStepTimeoutMs?: number;
  /** The caller retries a retryable failure around the step, so the fetch does not. */
  retriedOutside?: boolean;
};

export type OpenAICompatStepFailure = {
  error: unknown;
  format: OpenAICompatResponseFormat | undefined;
  prompt: OpenAICompatChatMessage[];
  /**
   * The replay records of the middleware invocation that sent this request,
   * by layer id: what the schema resend replays when this request's
   * rejection is the one that escaped.
   */
  replayRecords?: ReadonlyMap<string, MiddlewareReplayRecord>;
};

/**
 * One step's wire call, run with the prompt and sampling a middleware chose
 * for that step. `conversation` is absent when the middleware left the prompt
 * untouched, so the loop's own conversation is sent byte for byte.
 */
export type OpenAICompatStepRun = (overrides: {
  conversation?: OpenAICompatChatMessage[];
  options?: StreamOptions;
  /**
   * The response format a generate() middleware chose for this step: null
   * when it cleared the format, omitted when it left it unchanged.
   */
  responseFormat?: OpenAICompatResponseFormat | null;
  /**
   * The tools a generate() middleware declared for this step: null when it
   * removed them all, omitted when it left them unchanged.
   */
  tools?: OpenAICompatChatTool[] | null;
  /**
   * The tool choice a generate() middleware set for this step: null when it
   * cleared the choice, omitted when it left it unchanged.
   */
  toolChoice?: OpenAICompatToolChoiceWire | null;
  /**
   * The abort signal a generate() middleware handed the step's model call,
   * composed with the turn's own: either one cancels the request.
   */
  abortSignal?: AbortSignal;
  /**
   * generate() only: the per-request budget a middleware set through
   * `providerOptions.neurolink.timeoutMs`, replacing the step's own; `null`
   * when it removed the field, which means the provider's default budget.
   */
  stepTimeoutMs?: number | null;
  /**
   * The replay records of the middleware invocation sending this request,
   * kept with the request so a rejection carries its own.
   */
  replayRecords?: ReadonlyMap<string, MiddlewareReplayRecord>;
  pushChunk: (chunk: OpenAICompatStreamChunk) => void;
}) => Promise<OpenAICompatSSEResult>;

/**
 * A middleware's rewrite of one step's prompt, kept for a recovery request:
 * the conversation it sent, and where the loop's own conversation stood then
 * (the step's tool exchange is appended from there). Undefined when the
 * prompt went out unchanged.
 */
export type OpenAICompatStepRewrite =
  | {
      conversation: Array<Record<string, unknown>>;
      tail: { loop: Array<Record<string, unknown>>; from: number };
    }
  | undefined;

/**
 * Runs one step of the stream loop through the caller's model middleware
 * (transformParams, wrapStream, and the built-ins such as lifecycle and
 * analytics), the way generate() applies them once per step. The step's
 * deltas reach the turn through `pushChunk` after the middleware saw them.
 */
export type OpenAICompatMiddlewareStep = (step: {
  conversation: OpenAICompatChatMessage[];
  /** The tools this step's request declares, including any hydrated mid-turn. */
  tools: OpenAICompatChatTool[] | undefined;
  /**
   * Wire tool name → registry name for every name the turn has sent. The
   * step adds the names it sends.
   */
  toolNameFromWire: Map<string, string>;
  pushChunk: (chunk: OpenAICompatStreamChunk) => void;
  run: OpenAICompatStepRun;
  /** The response format this step sends, before any middleware. */
  responseFormat?: OpenAICompatResponseFormat;
  /** The tool choice this step sends, before any middleware. */
  toolChoice?: OpenAICompatToolChoiceWire;
  /** True when this request declares no tools, whatever a middleware adds. */
  toolFree?: boolean;
  /**
   * Usage the step spent before it failed (inspections a middleware completed),
   * billed by the loop when the step settles. Called at most once per step.
   */
  onFailedUsage?: (usage: OpenAICompatUsage) => void;
  /**
   * The schema resend only: the records, by layer id, of the request
   * whose rejection escaped the previous attempt of this step. An opted-in
   * layer with a record applies it instead of running `transformParams`.
   */
  replay?: ReadonlyMap<string, MiddlewareReplayRecord>;
  /**
   * Fits a request made around the step (a wrapStream inspecting the reply)
   * to the window, by what it sends. Returns the given list itself when it
   * fits.
   */
  fit?: (
    conversation: OpenAICompatChatMessage[],
    tools: OpenAICompatChatTool[] | undefined,
    format: OpenAICompatResponseFormat | undefined,
    maxTokens: number | undefined,
  ) => OpenAICompatChatMessage[];
}) => Promise<OpenAICompatSSEResult>;

/**
 * What a step's request sent in place of the loop's own, for the next step's
 * context guard. An absent field was left alone; `null` was cleared.
 */
export type OpenAICompatSentOverrides = {
  /** A tool-free continuation or re-ask: says nothing about other steps. */
  special: boolean;
  tools?: OpenAICompatChatTool[] | null;
  responseFormat?: OpenAICompatResponseFormat | null;
  maxTokens?: number | null;
};

export type StreamLoopArgs = {
  maxSteps: number;
  /** Added to each step's number in the tool records, so a rerun's steps follow the first run's. */
  stepIndexBase?: number;
  modelId: string;
  url: string;
  fetchImpl: typeof fetch;
  abortSignal: AbortSignal | undefined;
  /** Re-arm the idle timeout when any upstream wire bytes arrive. */
  onStreamActivity?: () => void;
  /** generate()'s wire and per-step budget; absent on stream(). */
  stepWire?: StepWire;
  options: StreamOptions;
  conversation: OpenAICompatChatMessage[];
  openAITools: OpenAICompatChatTool[] | undefined;
  /**
   * The wire `tool_choice` for one step. A function rather than a value
   * because a forced choice applies only to the first `toolChoiceSteps`
   * steps, and a caller's `prepareStep` hook may override it per step;
   * `steps` is the record of the steps completed so far, handed to that hook.
   * A forced choice names its tool by registry name: the loop sends it under
   * the wire name the request declares, once discovery has hydrated its tools.
   */
  stepToolChoice: (
    step: number,
    steps: StepResult<Record<string, Tool>>[],
  ) => Promise<OpenAICompatToolChoiceWire | undefined>;
  toolsRecord: Record<string, Tool>;
  /** Wire → registered tool-name map when sanitization was needed (see buildWireToolNameMaps). */
  toolNameFromWire?: Map<string, string>;
  toolsUsed: string[];
  toolExecutionSummaries: ToolExecutionSummaryInternal[];
  pushChunk: (chunk: OpenAICompatStreamChunk) => void;
  /** Signals the channel that no further chunks will arrive (success or error path alike). */
  closeChannel: () => void;
  resolveUsage: (u: DeferredUsage) => void;
  resolveFinish: (reason: string) => void;
  /**
   * `response_format` for this turn's requests, computed once up front from
   * `options.schema` (see `suppressResponseFormatWithTools`). Absent when no
   * schema was requested, or when tools suppress it.
   */
  responseFormat?: OpenAICompatResponseFormat;
  /**
   * The JSON Schema behind `responseFormat`, kept so the turn can fall back to
   * spelling it into the system prompt when the vendor rejects
   * `response_format` outright — the recovery generate() already applies.
   */
  responseFormatSchema?: Record<string, unknown>;
  /**
   * Fired once per step that echoes a `model` field on the wire (SSE
   * `chunk.model`, captured by `parseSSEStream` into `OpenAICompatSSEResult.model`).
   * Lets the caller learn what the SERVER actually served, distinct from the
   * pre-call resolved/requested `modelId` — a gateway or router can rewrite
   * an alias to a concrete model id. Not called when a step's response omits
   * `model` (some backends don't echo it), so the caller must keep its own
   * fallback.
   */
  onModelObserved?: (model: string) => void;
  /** Present when model middleware is configured: each step runs through it. */
  middlewareStep?: OpenAICompatMiddlewareStep;
  /**
   * Pushes a step's finish marker after a step that ran without middleware
   * (the middleware path pushes its own), so the stream counts as committed
   * once any step has finished, even one that only called tools.
   */
  pushStepFinish?: (
    pushChunk: (chunk: OpenAICompatStreamChunk) => void,
  ) => void;
  /**
   * False on a run that declares no tools (generate()'s tool-free schema
   * re-ask): a tool call the backend returns anyway is not run, and the
   * step's text is the answer. Omitted means tool calls are run.
   */
  dispatchTools?: boolean;
  /**
   * Called when a tools-off re-ask is discarded and the turn goes back to the
   * step before it, so state kept per step outside the loop can go back too.
   */
  onReaskRolledBack?: () => void;
  /**
   * Whether a schema resend in this loop replays opted-in middleware edits.
   * True for the turn's own loop (generate() and stream()); generate()'s
   * structured-output recovery reruns inherit it.
   */
  schemaResendReplay?: boolean;
  /**
   * Called when the vendor rejected `response_format` and the loop resent
   * the step with the schema in the system prompt, so a caller that also
   * falls back that way knows the loop already did.
   */
  onResponseFormatDropped?: () => void;
};

/**
 * One more run of the Chat Completions stream engine's loop after the caller's
 * stream drained (generate()'s schema recovery), with the tokens it spent.
 */
export type GenerateWireRerun = {
  finishReason: string;
  steps: number;
  /** Whether the step cap ended the run (its last allowed step ran tools). */
  stepCapped?: boolean;
  finalStepText: string;
  /** The rerun's reasoning, which goes with its answer when it replaces one. */
  reasoning?: string;
  responseFormatDropped: boolean;
  /** Whether the turn's last request carried a `response_format`. */
  schemaFormatSent?: boolean;
  /** Whether the turn's last request explicitly asked for plain text. */
  textFormatSent?: boolean;
  /** Whether a middleware, not the provider, produced the last answer. */
  answeredByMiddleware?: boolean;
  inputTokens: number;
  outputTokens: number;
  /** Cached prompt tokens, apart from `inputTokens`. */
  cacheReadTokens?: number;
  /** Prompt tokens written to the cache, apart from `inputTokens`. */
  cacheCreationTokens?: number;
  /** Reasoning tokens, a part of `outputTokens`. */
  reasoningTokens?: number;
};

export type OpenAICompatBuildBodyArgs = {
  modelId: string;
  messages: OpenAICompatChatMessage[];
  options: {
    maxTokens?: number | null;
    temperature?: number | null;
    topP?: number | null;
    presencePenalty?: number | null;
    frequencyPenalty?: number | null;
    seed?: number | null;
    stopSequences?: string[];
    /**
     * Provider-specific extra wire fields, spread verbatim onto the final
     * request body by `buildBody` (after the standard fields). This is the
     * explicit channel for non-OpenAI knobs (e.g. NVIDIA NIM's `top_k` /
     * `chat_template_kwargs`) — loose unknown keys returned from
     * `adjustBuildBodyOptions` are intentionally NOT forwarded.
     */
    extraBody?: Record<string, unknown>;
  };
  tools?: OpenAICompatChatTool[];
  toolChoice?: OpenAICompatToolChoiceWire;
  streaming: boolean;
  responseFormat?: OpenAICompatResponseFormat;
};

/** Set by the OpenAI route on a request it can also send in a plain form. */
export type OpenAICompatRefusalRepeat = {
  /**
   * A 400 or 422 is answered by sending the plain form, so it is not held
   * against a ModelPool member.
   */
  repeatsRefusal?: boolean;
};

/**
 * Per-stream lifecycle listeners returned from an OpenAIChatCompletionsProvider
 * subclass's `onStreamStart` hook. Every property is optional — provide only
 * what the subclass cares about. Used by LiteLLM to wire an OTel span around
 * the deferred analytics promises.
 */
export type OpenAICompatStreamLifecycleListeners = {
  /**
   * Fired once the deferred usage promise resolves with the final aggregated
   * token counts. promptTokens is the UNCACHED remainder; cacheReadTokens
   * carries the cached portion (non-overlapping convention), and
   * reasoningTokens is a subset of completionTokens.
   */
  onUsage?: (usage: DeferredUsage) => void;
  /**
   * Fired once the deferred finish promise resolves. `reason` is "stop",
   * "length", "tool-calls", "content-filter", or "error". When the loop
   * errored, the upstream cause is passed as `capturedError`.
   */
  onFinish?: (reason: string, capturedError?: unknown) => void;
};

/** One inner stream a `wrapStream` started, and what its request was sent with. */
export type OpenAICompatStreamRun = {
  ran: Promise<OpenAICompatSSEResult>;
  /**
   * Cancels this request alone (never the turn): aborted once the middleware
   * has passed another stream on, so a stream it discarded stops, or when it
   * cancels a stream that fed the step nothing.
   */
  cancel: AbortController;
  /** The step read a part of this request's stream. */
  fed?: boolean;
  /** The middleware cancelled this stream before the step read any of it. */
  cancelled?: boolean;
  /** `ran` has settled, fulfilled or rejected. */
  settled?: boolean;
  /** What `ran` rejected with. */
  failed?: { error: unknown };
  /** The step's prompt rewrite as this request left it (later steps). */
  rewrite: OpenAICompatStepRewrite;
  /** The conversation this request was sent on a first step, which sends the loop's own. */
  loopConversation?: Array<Record<string, unknown>>;
};

export type OpenAIResponsesInputContent =
  | { type: "input_text"; text: string }
  | {
      type: "input_image";
      image_url: string;
      detail?: "auto" | "low" | "high";
    };

export type OpenAIResponsesPhase = "commentary" | "final_answer";

/**
 * A reasoning output item. It goes back exactly as received, so fields not
 * named here are kept too.
 */
export type OpenAIResponsesReasoningItem = {
  type: "reasoning";
  id?: string;
  summary?: Array<{ type: string; text: string }>;
  encrypted_content?: string | null;
};

export type OpenAIResponsesInputItem =
  | {
      role: "system" | "user" | "assistant";
      content: string | OpenAIResponsesInputContent[];
      phase?: OpenAIResponsesPhase;
    }
  | {
      type: "function_call";
      call_id: string;
      name: string;
      arguments: string;
    }
  | { type: "function_call_output"; call_id: string; output: string }
  | OpenAIResponsesReasoningItem;

export type OpenAIResponsesTool = {
  type: "function";
  name: string;
  description?: string;
  parameters: JSONSchema7;
  strict: boolean;
};

export type OpenAIResponsesTextFormat =
  | { type: "text" }
  | { type: "json_object" }
  | {
      type: "json_schema";
      name: string;
      schema: JSONSchema7;
      description?: string;
      strict: boolean;
    };

export type OpenAIResponsesRequest = {
  model: string;
  input: OpenAIResponsesInputItem[];
  store: false;
  include: ["reasoning.encrypted_content"];
  stream?: true;
  tools?: OpenAIResponsesTool[];
  tool_choice?:
    | "auto"
    | "none"
    | "required"
    | { type: "function"; name: string };
  parallel_tool_calls?: boolean;
  max_output_tokens?: number;
  temperature?: number;
  top_p?: number;
  text?: { format: OpenAIResponsesTextFormat };
  reasoning?: { effort: string };
  user?: string;
};

/**
 * What one assistant turn has to send back on the next request: the reply's
 * output items in their order. A call keeps only its id, since its name and
 * arguments are read from the turn's message.
 */
export type OpenAIResponsesTurn = {
  items: Array<
    | { type: "reasoning"; item: OpenAIResponsesReasoningItem }
    | { type: "message"; text: string; phase?: OpenAIResponsesPhase }
    | { type: "function_call"; callId: string }
  >;
};

export type OpenAIResponsesOutputItem =
  | {
      type: "message";
      phase?: OpenAIResponsesPhase | null;
      content?: Array<{ type: string; text?: string }>;
    }
  | {
      type: "function_call";
      call_id: string;
      name: string;
      arguments: string;
    }
  | OpenAIResponsesReasoningItem;

export type OpenAIResponsesError = {
  code?: string | null;
  message?: string;
};

/** A `response` object: the JSON reply, and the payload of lifecycle events. */
export type OpenAIResponsesReply = {
  id?: string;
  model?: string;
  status?: string;
  error?: OpenAIResponsesError | null;
  incomplete_details?: { reason?: string } | null;
  output?: OpenAIResponsesOutputItem[];
  usage?: unknown;
};

export type OpenAIResponsesStreamEvent =
  | {
      type:
        | "response.created"
        | "response.completed"
        | "response.incomplete"
        | "response.failed";
      response: OpenAIResponsesReply;
    }
  | {
      type: "response.output_item.added" | "response.output_item.done";
      output_index: number;
      item: OpenAIResponsesOutputItem;
    }
  | { type: "response.output_text.delta"; delta: string }
  | {
      type: "response.reasoning_summary_text.delta";
      output_index: number;
      summary_index: number;
      delta: string;
    }
  | {
      type: "response.function_call_arguments.delta";
      output_index: number;
      delta: string;
    }
  | {
      type: "response.function_call_arguments.done";
      output_index: number;
      arguments: string;
    }
  | ({ type: "error" } & OpenAIResponsesError);
