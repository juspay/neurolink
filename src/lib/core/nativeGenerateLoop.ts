/**
 * The multi-step tool loop that the ai package's `generateText` used to supply.
 *
 * It deliberately loops over a provider's own `doGenerate` rather than over any
 * streaming machinery. That is the whole lesson of the reverted first attempt:
 * `doGenerate` is where the JSON-versus-SSE wire choice lives, along with the
 * 400 retry, the context-overflow refit and the provider's own structured-output
 * handling. Looping around the streaming path instead silently changed
 * generate() to send `stream: true` and broke ten providers against a
 * non-streaming body.
 *
 * Every provider whose delegating model exposes a v3-shaped `doGenerate` can
 * share this: the v3 result shape (`content` parts, `finishReason`, `usage`) is
 * the same across Anthropic, the OpenAI-compatible family and SageMaker.
 */

import { observeGeneration } from "../telemetry/observation.js";
import { StepSpans, withGeneration } from "../telemetry/withSpan.js";
import { logger } from "../utils/logger.js";
import { raceWithAbort } from "../utils/async/withTimeout.js";
import type {
  GenerationRecord,
  NativeGenerateLoopArgs,
  NativeGenerateLoopResult,
  SpanContent,
  StepResult,
  Tool,
  ToolExecutionSummaryInternal,
} from "../types/index.js";
import { guardToolExecutor } from "./toolExecutionGuards.js";
import { resolveLiveTool } from "../tools/toolDiscovery.js";
import {
  parseToolInput,
  resolveStepToolChoice,
  toNativeToolDeclaration,
  toPrepareStepRecord,
  toV3ToolChoice,
  validateToolInput,
} from "./generateStepHelpers.js";

/**
 * The names this request actually carries, in the record shape
 * `declaredTools` takes. `args.toolsRecord` can hold more than is declared
 * (discovery hydrates into it), so only the sent declarations answer "is it
 * offered".
 * Null prototype: a tool may be named `__proto__` or `constructor`.
 */
const declaredToolRecord = (
  tools: NativeGenerateLoopArgs["tools"],
): Record<string, true> => {
  const declared = Object.create(null) as Record<string, true>;
  for (const tool of tools ?? []) {
    if (typeof tool.name === "string") {
      declared[tool.name] = true;
    }
  }
  return declared;
};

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

export async function runNativeGenerateLoop(
  args: NativeGenerateLoopArgs,
  toolExecutionSummaries: ToolExecutionSummaryInternal[],
): Promise<NativeGenerateLoopResult> {
  const stepSpans = new StepSpans("generate");
  try {
    return await runGenerateSteps(args, toolExecutionSummaries, stepSpans);
  } finally {
    stepSpans.end();
  }
}

/**
 * One tool-free request through a provider's doGenerate: the request a
 * one-step, tool-less runNativeGenerateLoop sends, with the same span and the
 * same token accounting, for a follow-up that is not a tool loop (the Chat
 * Completions stream's structured-output re-ask).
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

async function runGenerateSteps(
  args: NativeGenerateLoopArgs,
  toolExecutionSummaries: ToolExecutionSummaryInternal[],
  stepSpans: StepSpans,
): Promise<NativeGenerateLoopResult> {
  const toolsUsed: string[] = [];
  let text = "";
  let reasoning = "";
  let finishReason = "stop";
  let rawFinishReason: string | undefined;
  let inputTokens = 0;
  let outputTokens = 0;
  let cacheReadTokens = 0;
  let cacheWriteTokens = 0;
  let reasoningTokens = 0;
  let steps = 0;
  // One bounded recovery re-ask per turn; see the empty-tool-calls branch.
  let reasked = false;
  // True only while the NEXT step is the recovery re-ask. `reasked` stays set
  // for the rest of the turn, so it cannot distinguish "this step is the
  // re-ask" from "the re-ask already happened" — and degrading a later,
  // unrelated failure would swallow a real error.
  let reaskPending = false;
  // The turn as it stood before the re-ask. The re-ask is a bonus request on
  // top of a call that already produced a result, so if it fails the honest
  // answer is that result — not a thrown turn.
  let preReask:
    | {
        text: string;
        finishReason: string;
        rawFinishReason?: string;
        reasoning: string;
      }
    | undefined;
  // A re-ask that supplied no answer leaves the turn as it stood before it;
  // its usage stays billed, its finish and reasoning go with it.
  const restoreBeforeEmptyReask = (): void => {
    if (preReask && text.trim() === "") {
      text = preReask.text;
      // A re-ask the provider filtered is the provider's answer to the turn:
      // the finish survives, the text is the one it replaces.
      // The filtered finish keeps the reasoning that came with it.
      if (finishReason !== "content-filter") {
        finishReason = preReask.finishReason;
        rawFinishReason = preReask.rawFinishReason;
        reasoning = preReask.reasoning;
      }
    }
  };
  const hasTools = Boolean(args.tools && args.tools.length > 0);
  // The declarations actually sent. It is the caller's own array and grows in
  // place when a tool joins toolsRecord mid-turn (discovery loads tools into
  // it), so anything the caller sized from it, such as the context guard's
  // fixed-overhead estimate, counts the new tools too.
  const liveTools = args.tools;
  const declare = args.declareTool ?? toNativeToolDeclaration;
  const declaredNames = declaredToolRecord(args.tools);
  // Completed-step records for `prepareStep`; one per step that returned.
  const stepRecords: StepResult<Record<string, Tool>>[] = [];

  for (let step = 0; step < args.maxSteps; step++) {
    steps = step + 1;
    stepSpans.begin(steps);
    if (liveTools) {
      const loaded: string[] = [];
      for (const name of Object.keys(args.toolsRecord)) {
        if (!declaredNames[name]) {
          liveTools.push(declare(name, args.toolsRecord[name]));
          declaredNames[name] = true;
          loaded.push(name);
        }
      }
      if (loaded.length > 0) {
        logger.debug(
          `[nativeGenerateLoop] ${loaded.length} tool(s) hydrated mid-turn via discovery: ${loaded.join(", ")}`,
        );
      }
    }
    // The forced-choice window and the caller's hook are resolved BEFORE the
    // re-ask override below: the re-ask has to win, since its whole point is
    // a request with tools disabled.
    // A request with no tools declares no tool_choice either: a hook that
    // forces a tool on a tool-less request (the schema reformat pass starts
    // every pass at step 0) would be a 400 on OpenAI-compatible backends.
    const stepToolChoice = hasTools
      ? await resolveStepToolChoice({
          base: args.toolChoice,
          step,
          toolChoiceSteps: args.toolChoiceSteps,
          prepareStep: args.prepareStep,
          steps: stepRecords,
          maxSteps: args.maxSteps,
          model: args.modelId,
          declaredTools: declaredToolRecord(liveTools),
          ...(args.abortSignal ? { abortSignal: args.abortSignal } : {}),
        })
      : undefined;
    const wireToolChoice = toV3ToolChoice(stepToolChoice);
    // Per-step context reclaim. The pre-dispatch budget check runs ONCE and
    // never sees the assistant turns and tool results this loop appends, which
    // is how a long agentic run overflows the model window mid-loop and loses
    // every completed step to a provider 400. The streaming paths have guarded
    // this for a while; generate() did not, so the identical turn reclaimed on
    // stream() and overflowed on generate().
    //
    // The provider supplies the guard because only it knows its wire shape.
    // Returning undefined leaves the conversation byte-identical, so a turn
    // that fits never pays a prompt-cache invalidation.
    const guarded = args.guardConversation?.(args.conversation);
    if (guarded) {
      args.conversation.splice(0, args.conversation.length, ...guarded);
    }
    const runThisStep = () =>
      generateObservedStep(args, {
        prompt: args.conversation,
        ...(liveTools && liveTools.length > 0 ? { tools: liveTools } : {}),
        // The v3 call option is an OBJECT — `{ type: "none" }`. Passing the
        // bare string "none" type-checks against `unknown` and is then
        // dropped by every converter that switches on `choice.type`, so the
        // re-ask silently went out unchanged. Caught by the stand-in asserting
        // the wire body, not by any live provider. The same applied to the
        // caller's own string-form choice, hence `toV3ToolChoice` above.
        ...(reasked
          ? { toolChoice: { type: "none" } }
          : wireToolChoice !== undefined
            ? { toolChoice: wireToolChoice }
            : {}),
        ...(args.responseFormat ? { responseFormat: args.responseFormat } : {}),
        ...(args.providerOptions
          ? { providerOptions: args.providerOptions }
          : {}),
        ...(args.maxOutputTokens
          ? { maxOutputTokens: args.maxOutputTokens }
          : {}),
        ...(args.temperature !== undefined
          ? { temperature: args.temperature }
          : {}),
        ...(args.topP !== undefined ? { topP: args.topP } : {}),
        ...(args.stopSequences && args.stopSequences.length > 0
          ? { stopSequences: args.stopSequences }
          : {}),
        ...(args.abortSignal ? { abortSignal: args.abortSignal } : {}),
      });

    let res: Awaited<ReturnType<typeof args.doGenerate>>;
    try {
      res = await stepSpans.run(runThisStep);
    } catch (stepError) {
      // Ported from GenerationHandler.recoverEmptyToolCallsFinish's catch: a
      // failed re-ask hands back the turn that already succeeded rather than
      // turning a degraded turn into a thrown one. The native port made the
      // re-ask a `continue`, so the failure surfaced from the NEXT step's
      // doGenerate and propagated instead.
      if (reaskPending && preReask) {
        logger.warn(
          "toolChoice: none re-ask failed; returning the original result",
          {
            error:
              stepError instanceof Error
                ? stepError.message
                : String(stepError),
          },
        );
        text = preReask.text;
        finishReason = preReask.finishReason;
        rawFinishReason = preReask.rawFinishReason;
        break;
      }
      throw stepError;
    }
    const wasReask = reaskPending;
    reaskPending = false;

    args.observeUsage?.(res.usage);

    const parts = asParts(res.content);
    // Each step REPLACES the text rather than appending: the final step's
    // answer is the turn's answer, matching what generateText reported.
    text = parts
      .filter((p) => p.type === "text" && typeof p.text === "string")
      .map((p) => p.text as string)
      .join("");
    // Reasoner models (DeepSeek `reasoning_content`, gateway `reasoning`,
    // OpenAI o-series) emit reasoning as its own V3 content part.
    //
    // Unlike `text`, this ACCUMULATES across steps. Each step's answer
    // supersedes the last, but each step's reasoning is its own thought:
    // replacing meant a tool loop reported only whatever the final step
    // happened to think, which is usually the shortest part and frequently
    // empty once the model just answers from the tool result. Concatenating
    // with nothing between them is what a stream() consumer accumulates from
    // the per-step reasoning chunks, so both surfaces agree on the turn.
    reasoning += parts
      .filter((p) => p.type === "reasoning" && typeof p.text === "string")
      .map((p) => p.text as string)
      .join("");

    const fr = res.finishReason;
    if (typeof fr === "string") {
      finishReason = fr;
    } else if (typeof fr === "object" && fr !== null) {
      const shaped = fr as { unified?: string; raw?: string };
      finishReason = shaped.unified ?? finishReason;
      rawFinishReason = shaped.raw ?? rawFinishReason;
    }

    const usage = res.usage as
      | { inputTokens?: unknown; outputTokens?: unknown }
      | undefined;
    outputTokens += readTotal(usage?.outputTokens);
    const inShaped = usage?.inputTokens as
      | {
          total?: number;
          noCache?: number;
          cacheRead?: number;
          cacheWrite?: number;
        }
      | undefined;
    // `total` on the shaped input-tokens object is cache-INCLUSIVE (noCache +
    // cacheRead + cacheWrite). Accumulating it into `inputTokens` — while ALSO
    // accumulating cacheRead/cacheWrite below — double-billed every cached
    // token: once folded into `input`, once again as the flat cache fields
    // `calculateCost` prices separately. `noCache` is the disjoint figure
    // `calculateCost` expects; fall back to the inclusive total only when a
    // provider hasn't populated `noCache` (i.e. it never reports cache usage).
    inputTokens +=
      typeof inShaped?.noCache === "number"
        ? inShaped.noCache
        : readTotal(usage?.inputTokens);
    cacheReadTokens += inShaped?.cacheRead ?? 0;
    cacheWriteTokens += inShaped?.cacheWrite ?? 0;
    const outShaped = usage?.outputTokens as { reasoning?: number } | undefined;
    reasoningTokens += Math.max(0, outShaped?.reasoning ?? 0);

    const calls = parts.filter((p) => p.type === "tool-call");
    const stepInputTokens =
      typeof inShaped?.noCache === "number"
        ? inShaped.noCache
        : readTotal(usage?.inputTokens);
    const stepOutputTokens = readTotal(usage?.outputTokens);
    // `input` is the PARSED object, as the stream loops record it: the v3
    // part carries the raw JSON string, and a hook reading
    // `steps.at(-1)?.toolCalls[0]?.input?.orderId` got undefined on
    // generate() while the same hook worked on stream().
    const stepToolCalls = calls.map((call) => ({
      toolName: String(call.toolName ?? ""),
      toolCallId: String(call.toolCallId ?? ""),
      input: parseToolInput(call.input).input,
    }));
    // Pushed now with empty results and filled in below once the tools have
    // run, so a hook consulted on the next step sees this step's outputs.
    const stepRecord = toPrepareStepRecord({
      stepNumber: step,
      content: parts,
      text,
      toolCalls: stepToolCalls,
      toolResults: [],
      finishReason,
      inputTokens: stepInputTokens,
      outputTokens: stepOutputTokens,
      ...(inShaped?.cacheRead !== undefined ||
      inShaped?.cacheWrite !== undefined
        ? {
            cacheReadTokens: inShaped?.cacheRead ?? 0,
            cacheWriteTokens: inShaped?.cacheWrite ?? 0,
          }
        : {}),
    });
    stepRecords.push(stepRecord);
    if (calls.length === 0) {
      // io.net's Llama endpoint ends a tool loop on `finish_reason:
      // tool_calls` carrying neither a tool call nor any text: the model's
      // JSON-shaped answer trips the vendor's tool-call parser, which drops it
      // and reports `content: null` with no `tool_calls`. There is nothing to
      // execute, so the loop would stop and hand the caller an empty turn even
      // though the tool ran. Replaying the request once with
      // `toolChoice: "none"` returns the answer.
      //
      // Ported from GenerationHandler.recoverEmptyToolCallsFinish, which runs
      // this on the ai-package path. That path is unreachable for every
      // provider driven by this loop — io.net among them, since it is a
      // Tier-2 catalog provider on the OpenAI-compatible base — so without
      // this the recovery would simply not happen for the provider it was
      // written for.
      const emptyToolCallsFinish =
        finishReason === "tool-calls" &&
        text.trim() === "" &&
        hasTools &&
        !reasked &&
        step + 1 < args.maxSteps;
      if (emptyToolCallsFinish) {
        reasked = true;
        reaskPending = true;
        preReask = { text, finishReason, rawFinishReason, reasoning };
        args.conversation.push({ role: "assistant", content: parts });
        continue;
      }
      if (wasReask) {
        restoreBeforeEmptyReask();
      }
      break;
    }
    // The re-ask went out with tool_choice "none": a backend that called a
    // tool anyway does not get it run. Its text, if any, is the answer, else
    // the turn stands as before the re-ask.
    if (wasReask) {
      logger.warn(
        "toolChoice: none re-ask returned tool calls; not executing them",
      );
      restoreBeforeEmptyReask();
      break;
    }

    // Tool turns go back in the message-builder shape each provider's own
    // conversion already round-trips: an assistant message of tool-call parts,
    // then one tool message of tool-result parts.
    args.conversation.push({ role: "assistant", content: parts });
    const resultParts: Array<Record<string, unknown>> = [];
    for (const call of calls) {
      const name = String(call.toolName ?? "");
      const id = String(call.toolCallId ?? "");
      const startTime = new Date();
      const parsed = parseToolInput(call.input);
      // resolveLiveTool also loads a deferred tool the model called by its
      // catalog name without searching first.
      const tool = resolveLiveTool(args.toolsRecord, name);
      const validated =
        parsed.error || typeof tool?.execute !== "function"
          ? parsed
          : await validateToolInput(tool, parsed.input);
      const input = validated.input;

      let output: unknown;
      let failure: string | undefined;
      const rejection = validated.error;
      if (typeof tool?.execute !== "function") {
        failure = `Tool not found: ${name}`;
        output = { error: failure };
        args.onRejectedToolCall?.(name, failure, id);
      } else if (rejection) {
        // An error tool-result rather than a throw: the model gets to see what
        // was wrong and correct it on the next step, which is what the SDK's
        // own validation did.
        failure = `Tool ${name}: ${rejection}`;
        output = { error: failure };
        args.onRejectedToolCall?.(name, failure, id);
      } else {
        try {
          // The turn's abort signal and the per-tool cap have to reach the
          // tool, or a wedged tool parks the loop inside `await execute` and
          // outlives the deadline that withTurnTimeout composed. Reuses the
          // guard every other native loop already applies.
          const guarded = guardToolExecutor(name, tool.execute, {
            ...(args.abortSignal ? { abortSignal: args.abortSignal } : {}),
            ...(args.toolTimeoutMs !== undefined
              ? { toolTimeoutMs: args.toolTimeoutMs }
              : {}),
          });
          output = await stepSpans.run(() =>
            guarded(input as Record<string, unknown>, {
              toolCallId: id,
              messages: [],
              ...(args.abortSignal ? { abortSignal: args.abortSignal } : {}),
            }),
          );
          toolsUsed.push(name);
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          // An empty message (`throw new Error()`) is still a failure: without
          // a text the summary would carry no `error` and the call would
          // count as a tool that ran. Same wording as the stream engine.
          failure = message || `Tool '${name}' failed.`;
          output = { error: failure };
        }
      }

      toolExecutionSummaries.push({
        toolCallId: id,
        toolName: name,
        input,
        ...(failure ? { error: failure } : { output }),
        startTime,
        endTime: new Date(),
        stepIndex: step,
      });
      resultParts.push({ type: "tool-result", toolCallId: id, output });
      stepRecord.toolResults.push({ toolName: name, toolCallId: id, output });
    }
    args.conversation.push({ role: "tool", content: resultParts });
  }

  return {
    text,
    ...(reasoning ? { reasoning } : {}),
    finishReason,
    ...(rawFinishReason ? { rawFinishReason } : {}),
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    ...(reasoningTokens > 0 ? { reasoningTokens } : {}),
    toolsUsed,
    steps,
  };
}
