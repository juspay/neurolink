/**
 * One tool-free request through a provider's own `doGenerate`.
 *
 * It calls `doGenerate` rather than any streaming machinery, because
 * `doGenerate` is where the JSON-versus-SSE wire choice lives, along with the
 * provider's retries and its structured-output handling. An earlier loop that
 * went around the streaming path instead sent `stream: true` from generate()
 * and broke ten providers against a non-streaming body.
 *
 * The multi-step tool loop that used to live in this file is gone: every
 * provider's generate() now runs on the shared loop engine (see
 * `generateOnEngine.ts`).
 */

import { observeGeneration } from "../telemetry/observation.js";
import { StepSpans, withGeneration } from "../telemetry/withSpan.js";
import { raceWithAbort } from "../utils/async/withTimeout.js";
import type {
  GenerationRecord,
  NativeGenerateLoopArgs,
  SpanContent,
} from "../types/index.js";

const asParts = (value: unknown): Array<Record<string, unknown>> =>
  Array.isArray(value) ? (value as Array<Record<string, unknown>>) : [];

const readTotal = (value: unknown): number =>
  typeof value === "object" &&
  value !== null &&
  typeof (value as { total?: unknown }).total === "number"
    ? (value as { total: number }).total
    : 0;

function describeV3Response(
  res: Awaited<ReturnType<NativeGenerateLoopArgs["doGenerate"]>>,
): GenerationRecord {
  const parts = asParts(res.content);
  const usage = res.usage as
    | {
        inputTokens?: {
          total?: number;
          noCache?: number;
          cacheRead?: number;
          cacheWrite?: number;
        };
        outputTokens?: { total?: number; reasoning?: number };
      }
    | undefined;
  const finish = res.finishReason;
  const response = res.response as { modelId?: string } | undefined;
  const toolCalls = parts
    .filter((p) => p.type === "tool-call")
    .map((p) => ({
      id: p.toolCallId as string,
      name: p.toolName as string,
      args: p.input as SpanContent,
    }));
  const reasoning = parts
    .filter((p) => p.type === "reasoning" && typeof p.text === "string")
    .map((p) => p.text as string)
    .join("");
  return {
    responseModel:
      typeof response?.modelId === "string" ? response.modelId : undefined,
    output: {
      text: parts
        .filter((p) => p.type === "text" && typeof p.text === "string")
        .map((p) => p.text as string)
        .join(""),
      ...(reasoning ? { reasoning } : {}),
      ...(toolCalls.length > 0 ? { toolCalls } : {}),
    },
    usage: usage
      ? {
          inputTokens: usage.inputTokens?.noCache ?? usage.inputTokens?.total,
          outputTokens: usage.outputTokens?.total,
          cacheReadTokens: usage.inputTokens?.cacheRead,
          cacheCreationTokens: usage.inputTokens?.cacheWrite,
          reasoningTokens: usage.outputTokens?.reasoning,
        }
      : undefined,
    finishReason:
      typeof finish === "string"
        ? finish
        : (finish as { unified?: string } | undefined)?.unified,
  };
}

function generateObservedStep(
  args: NativeGenerateLoopArgs,
  request: Parameters<NativeGenerateLoopArgs["doGenerate"]>[0],
): ReturnType<NativeGenerateLoopArgs["doGenerate"]> {
  return withGeneration(
    {
      provider: args.provider,
      model: args.modelId,
      modelParameters: {
        temperature: args.temperature,
        maxTokens: args.maxOutputTokens,
        topP: args.topP,
      },
      input: { messages: args.conversation },
    },
    async (span) => {
      const res = await args.runStep(() => args.doGenerate(request));
      observeGeneration(span, {
        provider: args.provider,
        model: args.modelId,
        ...describeV3Response(res),
        aborted: args.abortSignal?.aborted,
      });
      return res;
    },
  );
}

/**
 * One tool-free request through a provider's doGenerate, with a generation
 * span and token accounting, for a follow-up that is not a tool loop (the
 * Chat Completions stream's structured-output re-ask).
 */
export async function runSingleGenerateRequest(args: {
  doGenerate: NativeGenerateLoopArgs["doGenerate"];
  provider: string;
  modelId: string;
  conversation: Array<Record<string, unknown>>;
  responseFormat?: Record<string, unknown>;
  maxOutputTokens?: number;
  abortSignal?: AbortSignal;
}): Promise<{
  text: string;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  /** Prompt tokens written to the cache, apart from `inputTokens`. */
  cacheCreationTokens: number;
  /** The reasoning part of `outputTokens`, when the provider reported one. */
  reasoningTokens: number;
}> {
  const loopArgs: NativeGenerateLoopArgs = {
    doGenerate: args.doGenerate,
    provider: args.provider,
    modelId: args.modelId,
    conversation: args.conversation,
    toolsRecord: {},
    maxSteps: 1,
    ...(args.maxOutputTokens ? { maxOutputTokens: args.maxOutputTokens } : {}),
    ...(args.abortSignal ? { abortSignal: args.abortSignal } : {}),
    runStep: (call) => call(),
  };
  const stepSpans = new StepSpans("generate");
  try {
    stepSpans.begin(1);
    // No middleware starts work for a turn that is already cancelled.
    args.abortSignal?.throwIfAborted();
    // Settles when the signal fires, even if a middleware ignores it.
    const res = await raceWithAbort(
      stepSpans.run(() =>
        generateObservedStep(loopArgs, {
          prompt: args.conversation,
          ...(args.responseFormat
            ? { responseFormat: args.responseFormat }
            : {}),
          ...(args.maxOutputTokens
            ? { maxOutputTokens: args.maxOutputTokens }
            : {}),
          ...(args.abortSignal ? { abortSignal: args.abortSignal } : {}),
        }),
      ),
      args.abortSignal,
    );
    const text = asParts(res.content)
      .filter((p) => p.type === "text" && typeof p.text === "string")
      .map((p) => p.text as string)
      .join("");
    const usage = res.usage as
      | { inputTokens?: unknown; outputTokens?: unknown }
      | undefined;
    const inShaped = usage?.inputTokens as
      | { noCache?: number; cacheRead?: number; cacheWrite?: number }
      | undefined;
    const outShaped = usage?.outputTokens as { reasoning?: number } | undefined;
    // Cached prompt tokens are billed too, apart from `inputTokens`.
    const cacheReadTokens =
      typeof inShaped?.cacheRead === "number" ? inShaped.cacheRead : 0;
    const cacheCreationTokens =
      typeof inShaped?.cacheWrite === "number" ? inShaped.cacheWrite : 0;
    return {
      text,
      reasoningTokens:
        typeof outShaped?.reasoning === "number" ? outShaped.reasoning : 0,
      cacheReadTokens,
      cacheCreationTokens,
      // The uncached part: noCache when reported, else the total (which
      // includes the cached tokens, read and written) less them, so no
      // bucket is counted twice.
      inputTokens:
        typeof inShaped?.noCache === "number"
          ? inShaped.noCache
          : Math.max(
              0,
              readTotal(usage?.inputTokens) -
                cacheReadTokens -
                cacheCreationTokens,
            ),
      outputTokens: readTotal(usage?.outputTokens),
    };
  } finally {
    stepSpans.end();
  }
}
