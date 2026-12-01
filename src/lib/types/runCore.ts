/**
 * Typed events for `NeuroLink.run()`, the single core every public method is
 * meant to sit on (plan "One stream core, rules as data", step 1).
 *
 * This is the text kind only. The plan's other kinds (decide answers,
 * transcripts, vectors, media) get their events when they move onto `run()`.
 */
import type { TokenUsage } from "./analytics.js";
import type { GenerateStopReason } from "./generate.js";
import type { StreamOptions } from "./stream.js";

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
   * The answer of a multi-step turn: the last step's text. The text events
   * carry every step's text, as stream() does; generate() returns only this.
   */
  answerText?: string;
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
  }>;
  toolsUsed: string[];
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
};

/** What `run()` takes: the same options as `stream()`. */
export type RunOptions = StreamOptions;

/**
 * Looks up a provider's request format (its descriptor's `wire`); the runCore
 * collect path covers the providers that answer `"openai-chat"`.
 */
export type RunCoreWireLookup = (provider: string) => string | undefined;
