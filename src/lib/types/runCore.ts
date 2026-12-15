/**
 * Typed events for `NeuroLink.run()`, the single core every public method is
 * meant to sit on (plan "One stream core, rules as data", step 1).
 *
 * RunEvent stays closed over text events for existing callers. Tagged requests
 * use RunRequestEvent to select the events for their kind.
 */
import type { TokenUsage } from "./analytics.js";
import type { DecisionOptions, DecisionResult } from "./decision.js";
import type { DynamicOptions } from "./dynamic.js";
import type {
  EnhancedGenerateResult,
  GenerateOptions,
  GenerateResult,
  GenerateStopReason,
  TextGenerationOptions,
} from "./generate.js";
import type {
  AIProvider,
  EmbedInput,
  NeurolinkCredentials,
} from "./providers.js";
import type {
  ProviderStreamChunk,
  StreamOptions,
  StreamResult,
} from "./stream.js";
import type {
  TranscribeOptions,
  TranscribeResult,
  TranscribeStreamEvent,
  TranscribeStreamOptions,
} from "./transcribe.js";

/** The first event of every run: who is answering. */
export type RunStartEvent = {
  type: "start";
  provider: string;
  model: string;
  requestId: string;
};

/** A piece of the answer's text, in order. */
export type RunTextEvent = {
  type: "text";
  delta: string;
};

/** A piece of the model's reasoning, in order, when the provider sends it. */
export type RunReasoningEvent = {
  type: "reasoning";
  delta: string;
};

/** A tool call the model made, with its complete arguments. */
export type RunToolCallEvent = {
  type: "tool-call";
  toolCallId?: string;
  toolName: string;
  args: Record<string, unknown>;
};

/** The output of a tool call the core ran. */
export type RunToolResultEvent = {
  type: "tool-result";
  toolCallId?: string;
  toolName: string;
  output: unknown;
  /** How long the tool ran, when the provider path measured it. */
  durationMs?: number;
  /** When the tool started, epoch milliseconds, when the provider path recorded it. */
  startedAt?: number;
  /**
   * Set when the call did not run to a result: an unregistered tool, input
   * the tool's schema rejected, or a tool that threw. `output` then carries
   * the recorded failure; the step cap can end the turn before the model is
   * asked again, so it may never have seen it.
   */
  isError?: boolean;
};

/** The parsed object of a turn that asked for a schema. */
export type RunObjectEvent = {
  type: "object";
  value: unknown;
};

/** Token counts for the whole run. */
export type RunUsageEvent = {
  type: "usage";
  usage: TokenUsage;
};

/** Why the run ended, unified, plus the provider's own value when known. */
export type RunFinishEvent = {
  type: "finish";
  reason: string;
  rawReason?: string;
  /** Why the agentic turn ended (completed, step cap, provider error). */
  stopReason?: GenerateStopReason;
  /** Model calls the turn made. */
  stepsUsed?: number;
  /**
   * The answer of a multi-step turn (the last step's text) or one that
   * schema recovery replaced, even a single-step turn. The text events carry
   * every step's text, as stream() does; generate() returns only this. Use it
   * whenever defined, an empty string included.
   */
  answerText?: string;
  /**
   * The reasoning that goes with an answer the engine settled itself (a
   * replaced answer, or reasoning restored after a discarded tools-off re-ask).
   * It replaces the reasoning the `reasoning` events carried; use it whenever
   * defined, an empty string included.
   */
  answerReasoning?: string;
};

/** A failure. The run ends after it. */
export type RunErrorEvent = {
  type: "error";
  message: string;
  error: unknown;
};

/** Every event `run()` yields for the text kind. */
export type RunEvent =
  | RunStartEvent
  | RunTextEvent
  | RunReasoningEvent
  | RunToolCallEvent
  | RunToolResultEvent
  | RunObjectEvent
  | RunUsageEvent
  | RunFinishEvent
  | RunErrorEvent;

/** What collecting a run's events produces, before schema recovery. */
export type RunCoreCollected = {
  content: string;
  provider?: string;
  model?: string;
  usage?: TokenUsage;
  finishReason?: string;
  rawFinishReason?: string;
  stopReason?: GenerateStopReason;
  stepsUsed?: number;
  structuredData?: unknown;
  hasObject: boolean;
  /** Reasoning deltas joined, across every step. */
  reasoning: string;
  toolCalls: Array<{
    toolCallId: string;
    toolName: string;
    args: Record<string, unknown>;
  }>;
  toolResults: unknown[];
  /** One entry per tool run, in the shape toToolExecutionRecords reads. */
  toolExecutions: Array<{
    name: string;
    input: unknown;
    output: unknown;
    duration: number;
    startedAt?: number;
    /** Set when the call failed rather than ran to a result. */
    isError?: boolean;
  }>;
  toolsUsed: string[];
  /**
   * True once a tool call ran to a result (`enhancedWithTools`). Absent reads
   * as false.
   */
  toolsRan?: boolean;
};

/**
 * Per-turn details a provider's stream path records for `run()` under a
 * hidden metadata key: the step count and stop reason generate() reports, and
 * the id of each tool call, in execution order.
 */
export type RunCoreStreamDetails = {
  stepsUsed: number;
  stopReason: GenerateStopReason;
  toolCallIds: string[];
  /** Each tool execution's start time, epoch milliseconds, in execution order. */
  toolStartTimes: number[];
  /** The last step's text, which is generate()'s answer for a tool turn. */
  finalStepText: string;
  /**
   * Whether each tool execution failed, in execution order. Absent reads as
   * no failures.
   */
  toolErrors?: boolean[];
  /**
   * The turn's answer when generate()'s schema recovery replaced it, on a turn
   * answered through the stream engine. The streamed text deltas are the
   * replaced attempt's; this is what generate() returns as `content`.
   */
  answerText?: string;
  /**
   * The replacing attempt's reasoning, which goes with `answerText`. It can
   * be set without `answerText`: a discarded empty re-ask restores the
   * original reasoning and leaves the answer alone.
   */
  answerReasoning?: string;
};

/** The original, untagged text request. */
export type RunOptions = StreamOptions;

export type RunEmbedOptions = {
  provider: string;
  model?: string;
  credentials?: NeurolinkCredentials;
  abortSignal?: AbortSignal;
} & (
  | { input: string | EmbedInput; texts?: never }
  | { texts: string[]; input?: never }
);

export type RunImageOptions = GenerateOptions & {
  model: string;
  output?: { mode?: "text"; format?: never };
};

export type RunVideoOptions = GenerateOptions & {
  output: { mode: "video" };
};

export type RunSpeechOptions = GenerateOptions & {
  tts: { enabled: true };
  output?: { mode?: "text" };
};

export type RunTranscribeRequest =
  | {
      kind: "transcribe";
      stream?: false;
      options: TranscribeOptions;
      signal?: AbortSignal;
    }
  | {
      kind: "transcribe";
      stream: true;
      options: TranscribeStreamOptions;
      signal?: AbortSignal;
    };

export type RunSpeechRequest =
  | { kind: "speech"; stream?: false; options: RunSpeechOptions }
  | {
      kind: "speech";
      stream: true;
      options: StreamOptions & { tts: { enabled: true } };
    };

/** The envelope stays outside the options passed to the legacy implementation. */
export type RunRequest =
  | { kind: "text"; options: RunOptions | DynamicOptions }
  | { kind: "decide"; options: DecisionOptions }
  | RunTranscribeRequest
  | { kind: "embed"; options: RunEmbedOptions }
  | { kind: "image"; options: RunImageOptions }
  | { kind: "video"; options: RunVideoOptions }
  | RunSpeechRequest;

export type RunNonTextRequest = Exclude<RunRequest, { kind: "text" }>;

export type RunAnswerEvent = {
  type: "answer";
  result: DecisionResult;
};

export type RunTranscriptEvent =
  | { type: "transcript"; stream: false; result: TranscribeResult }
  | { type: "transcript"; stream: true; event: TranscribeStreamEvent };

export type RunVectorsEvent = {
  type: "vectors";
  vectors: number[][];
};

export type RunMediaEvent =
  | {
      type: "media";
      kind: "image";
      imageOutput: NonNullable<GenerateResult["imageOutput"]>;
      result: GenerateResult;
    }
  | {
      type: "media";
      kind: "video";
      video: NonNullable<GenerateResult["video"]>;
      result: GenerateResult;
    }
  | {
      type: "media";
      kind: "speech";
      stream: false;
      audio: NonNullable<GenerateResult["audio"]>;
      result: GenerateResult;
    }
  | {
      type: "media";
      kind: "speech";
      stream: true;
      chunk: Extract<ProviderStreamChunk, { type: "audio" | "tts_audio" }>;
    };

export type RunPayloadByKind = {
  decide: RunAnswerEvent;
  transcribe: RunTranscriptEvent;
  embed: RunVectorsEvent;
  image: Extract<RunMediaEvent, { kind: "image" }>;
  video: Extract<RunMediaEvent, { kind: "video" }>;
  speech: Extract<RunMediaEvent, { kind: "speech" }>;
};

export type RunPayloadEvent = RunPayloadByKind[keyof RunPayloadByKind];

export type RunRequestEvent<K extends RunRequest["kind"] = RunRequest["kind"]> =
  K extends "text"
    ? RunEvent
    : K extends keyof RunPayloadByKind
      ?
          | RunStartEvent
          | RunPayloadByKind[K]
          | RunUsageEvent
          | RunFinishEvent
          | RunErrorEvent
      : never;

/** Each callback enters the existing implementation without calling run(). */
export type RunExecution = {
  decide: (options: DecisionOptions) => Promise<DecisionResult>;
  transcribe: (options: TranscribeOptions) => Promise<TranscribeResult>;
  transcribeStream: (
    options: TranscribeStreamOptions,
  ) => AsyncIterable<TranscribeStreamEvent>;
  embeddingProvider: (
    options: RunEmbedOptions,
  ) => Promise<Pick<AIProvider, "embed" | "embedMany">>;
  generate: (options: GenerateOptions) => Promise<GenerateResult>;
  stream: (options: StreamOptions) => Promise<StreamResult>;
};

/** Provider callbacks retain the original options and start time. */
export type RunProviderMediaExecution = (
  options: TextGenerationOptions,
  startTime: number,
) => Promise<EnhancedGenerateResult>;

export type RunAdapter<
  K extends keyof RunPayloadByKind,
  Result = void,
> = AsyncGenerator<RunPayloadByKind[K] | RunUsageEvent, Result>;

/**
 * Looks up a provider's request format (its descriptor's `wire`). Kept for
 * callers that imported it: the shared Chat Completions providers always
 * answer generate() through their stream engine, so nothing in the package
 * calls one.
 */
export type RunCoreWireLookup = (provider: string) => string | undefined;
