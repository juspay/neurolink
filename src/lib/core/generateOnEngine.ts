/**
 * generate() on the shared loop engine.
 *
 * The engine owns the step loop and the tool dispatch; this file is the
 * adapter that tells it what a step is. It keeps the arguments and the result
 * of the native generate loop it replaced, so a provider's call site did not
 * change shape.
 *
 * A step is still one call to the provider's own `doGenerate`, never the
 * streaming path: `doGenerate` is where the JSON-versus-SSE wire choice, the
 * provider's retries and its structured-output handling live. That is the
 * lesson of an earlier attempt that looped around the streaming path and sent
 * `stream: true` from generate().
 *
 * What a caller sees is kept as it was: the answer is the last step's text,
 * a failed tool goes back to the model as `{ error }`, tool input is checked
 * against the tool's schema, a refused call raises its event, an empty
 * tool-calls finish is re-asked once with tools off, a tool has no deadline
 * unless the caller set one, and a cancelled turn throws.
 */

import { resolveLiveTool } from "../tools/toolDiscovery.js";
import type {
  AgenticLoopAdapter,
  AgenticLoopToolCall,
  NativeGenerateLoopArgs,
  NativeGenerateLoopResult,
  SpanContent,
  StepResult,
  Tool,
  ToolExecutionSummaryInternal,
} from "../types/index.js";
import { logger } from "../utils/logger.js";
import {
  parseToolInput,
  resolveStepToolChoice,
  toNativeToolDeclaration,
  toPrepareStepRecord,
  toV3ToolChoice,
  validateToolInput,
} from "./generateStepHelpers.js";
import { runAgenticLoop } from "./loopEngine.js";
import { guardToolExecutor } from "./toolExecutionGuards.js";

/**
 * The names this request actually carries. `args.toolsRecord` can hold more
 * than is declared (discovery hydrates into it), so only the sent declarations
 * answer "is it offered". Null prototype: a tool may be named `__proto__`.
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

const joinText = (
  parts: Array<Record<string, unknown>>,
  type: "text" | "reasoning",
): string =>
  parts
    .filter((p) => p.type === type && typeof p.text === "string")
    .map((p) => p.text as string)
    .join("");

export async function runGenerateOnEngine(
  args: NativeGenerateLoopArgs,
  toolExecutionSummaries: ToolExecutionSummaryInternal[],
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
  let currentStep = 0;
  // One bounded recovery re-ask per turn; see `executeStep`.
  let reasked = false;
  // True only while the NEXT step is the recovery re-ask.
  let reaskPending = false;
  // Set by a step that wants the re-ask, read by the engine's retry hook.
  let reaskWanted: Array<Record<string, unknown>> | undefined;
  // The turn ran to its own end: the model's final answer came back, or the
  // last allowed step's tools ran. A signal that fires after that cancels
  // nothing.
  let completed = false;
  // The re-ask's own request failed: the turn that already succeeded stands.
  let reaskFailed = false;
  // The turn as it stood before the re-ask. The re-ask is a bonus request on
  // top of a call that already produced a result, so if it fails the honest
  // answer is that result, not a thrown turn.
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
  let currentRecord: StepResult<Record<string, Tool>> | undefined;
  // A call whose arguments were not valid JSON, by the call the engine hands
  // back to `validateInput`.
  const parseFailures = new WeakMap<AgenticLoopToolCall, string>();
  // The tool behind each executor handed to the engine, for its input schema.
  const toolBehind = new WeakMap<object, Tool>();

  const adapter: AgenticLoopAdapter<
    Array<Record<string, unknown>>,
    Array<Record<string, unknown>>
  > = {
    providerLabel: args.provider,
    maxSteps: args.maxSteps,
    // `args.runStep` is the provider's own retry around the request.
    ownsStepRetry: true,
    toolDispatch: {
      validateInput: async (tool, callArgs, call) => {
        const parseError = parseFailures.get(call);
        if (parseError !== undefined) {
          return { input: callArgs, error: parseError };
        }
        return validateToolInput(toolBehind.get(tool), callArgs);
      },
      onRejectedCall: (name, error, toolCallId) =>
        args.onRejectedToolCall?.(name, error, toolCallId),
      bareFailurePayload: true,
      recordToolTiming: true,
    },
    // Every lookup goes through here (the engine is given no tool record), so
    // a deferred tool the model called by its catalog name is loaded as well.
    resolveToolOnMiss: (name) => {
      const tool = resolveLiveTool(args.toolsRecord, name);
      const execute = tool?.execute;
      if (!tool || typeof execute !== "function") {
        return undefined;
      }
      const executor = {
        execute: async (
          input: Record<string, unknown>,
          opts: unknown,
        ): Promise<unknown> => {
          // The turn's abort signal and the caller's per-tool cap have to
          // reach the tool, or a wedged tool parks the turn inside `execute`
          // and outlives the deadline composed around it.
          const guarded = guardToolExecutor(name, execute, {
            ...(args.abortSignal ? { abortSignal: args.abortSignal } : {}),
            ...(args.toolTimeoutMs !== undefined
              ? { toolTimeoutMs: args.toolTimeoutMs }
              : {}),
          });
          try {
            const output = await guarded(input, {
              toolCallId: (opts as { toolCallId?: string }).toolCallId ?? "",
              messages: [],
              ...(args.abortSignal ? { abortSignal: args.abortSignal } : {}),
            });
            toolsUsed.push(name);
            return output;
          } catch (err) {
            // An empty message (`throw new Error()`) is still a failure:
            // without a text the summary would carry no `error` and the call
            // would count as a tool that ran.
            const message = err instanceof Error ? err.message : String(err);
            if (!message) {
              throw new Error(`Tool '${name}' failed.`, { cause: err });
            }
            throw err;
          }
        },
      };
      toolBehind.set(executor, tool);
      return executor;
    },

    buildStepRequest: async (conversation, step) => {
      currentStep = step;
      steps = step + 1;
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
            `[generateOnEngine] ${loaded.length} tool(s) hydrated mid-turn via discovery: ${loaded.join(", ")}`,
          );
        }
      }
      // The forced-choice window and the caller's hook are resolved BEFORE
      // the re-ask override below: the re-ask has to win, since its whole
      // point is a request with tools disabled. A request with no tools
      // declares no tool_choice either.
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
      // Per-step context reclaim: the pre-dispatch budget check runs once and
      // never sees the assistant turns and tool results this turn appends.
      // Returning undefined leaves the conversation byte-identical, so a turn
      // that fits never pays a prompt-cache invalidation.
      const guarded = args.guardConversation?.(conversation);
      if (guarded) {
        conversation.splice(0, conversation.length, ...guarded);
      }
      return {
        raw: {
          prompt: conversation,
          ...(liveTools && liveTools.length > 0 ? { tools: liveTools } : {}),
          // The v3 call option is an OBJECT: `{ type: "none" }`.
          ...(reasked
            ? { toolChoice: { type: "none" } }
            : wireToolChoice !== undefined
              ? { toolChoice: wireToolChoice }
              : {}),
          ...(args.responseFormat
            ? { responseFormat: args.responseFormat }
            : {}),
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
        },
        generation: {
          provider: args.provider,
          model: args.modelId,
          modelParameters: {
            temperature: args.temperature,
            maxTokens: args.maxOutputTokens,
            topP: args.topP,
          },
          input: { messages: conversation },
        },
      };
    },

    executeStep: async (request) => {
      let res: Awaited<ReturnType<NativeGenerateLoopArgs["doGenerate"]>>;
      try {
        res = await args.runStep(() =>
          args.doGenerate(
            request.raw as Parameters<NativeGenerateLoopArgs["doGenerate"]>[0],
          ),
        );
      } catch (stepError) {
        // A failed re-ask hands back the turn that already succeeded; the
        // caller of this function reads the flag once the engine has thrown.
        reaskFailed = reaskPending && preReask !== undefined;
        throw stepError;
      }
      const wasReask = reaskPending;
      reaskPending = false;
      completed = false;

      args.observeUsage?.(res.usage);

      const parts = asParts(res.content);
      // Each step REPLACES the text rather than appending: the final step's
      // answer is the turn's answer.
      text = joinText(parts, "text");
      const stepText = text;
      // Unlike `text`, reasoning ACCUMULATES across steps: each step's
      // reasoning is its own thought.
      const stepReasoning = joinText(parts, "reasoning");
      reasoning += stepReasoning;

      const fr = res.finishReason;
      if (typeof fr === "string") {
        finishReason = fr;
      } else if (typeof fr === "object" && fr !== null) {
        const shaped = fr as { unified?: string; raw?: string };
        finishReason = shaped.unified ?? finishReason;
        rawFinishReason = shaped.raw ?? rawFinishReason;
      }
      const stepFinishReason = finishReason;

      const usage = res.usage as
        | { inputTokens?: unknown; outputTokens?: unknown }
        | undefined;
      const inShaped = usage?.inputTokens as
        | {
            total?: number;
            noCache?: number;
            cacheRead?: number;
            cacheWrite?: number;
          }
        | undefined;
      const outShaped = usage?.outputTokens as
        | { reasoning?: number }
        | undefined;
      // `total` on the shaped input-tokens object is cache-INCLUSIVE.
      // `noCache` is the disjoint figure cost calculation expects; fall back
      // to the inclusive total only when a provider reports no cache usage.
      const stepInputTokens =
        typeof inShaped?.noCache === "number"
          ? inShaped.noCache
          : readTotal(usage?.inputTokens);
      const stepOutputTokens = readTotal(usage?.outputTokens);
      inputTokens += stepInputTokens;
      outputTokens += stepOutputTokens;
      cacheReadTokens += inShaped?.cacheRead ?? 0;
      cacheWriteTokens += inShaped?.cacheWrite ?? 0;
      reasoningTokens += Math.max(0, outShaped?.reasoning ?? 0);

      const calls = parts.filter((p) => p.type === "tool-call");
      // Pushed now with empty results and filled in once the tools have run,
      // so a hook consulted on the next step sees this step's outputs.
      currentRecord = toPrepareStepRecord({
        stepNumber: currentStep,
        content: parts,
        text,
        // `input` is the PARSED object, as the stream loops record it.
        toolCalls: calls.map((call) => ({
          toolName: String(call.toolName ?? ""),
          toolCallId: String(call.toolCallId ?? ""),
          input: parseToolInput(call.input).input,
        })),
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
      stepRecords.push(currentRecord);

      let toolCalls: AgenticLoopToolCall[] = [];
      reaskWanted = undefined;
      if (calls.length === 0) {
        // A backend can end a tool loop on a tool-calls finish that carries
        // neither a call nor any text (its tool-call parser dropped the
        // model's answer). There is nothing to execute, so the turn would end
        // empty. One request with tools off returns the answer.
        if (
          finishReason === "tool-calls" &&
          text.trim() === "" &&
          hasTools &&
          !reasked &&
          currentStep + 1 < args.maxSteps
        ) {
          reaskWanted = parts;
        } else if (wasReask) {
          restoreBeforeEmptyReask();
        }
      } else if (wasReask) {
        // The re-ask went out with tool_choice "none": a backend that called
        // a tool anyway does not get it run. Its text, if any, is the answer,
        // else the turn stands as before the re-ask.
        logger.warn(
          "toolChoice: none re-ask returned tool calls; not executing them",
        );
        restoreBeforeEmptyReask();
      } else {
        toolCalls = calls.map((call) => {
          const parsed = parseToolInput(call.input);
          const toolCall: AgenticLoopToolCall = {
            id: String(call.toolCallId ?? ""),
            name: String(call.toolName ?? ""),
            args: parsed.input as Record<string, unknown>,
          };
          if (parsed.error !== undefined) {
            parseFailures.set(toolCall, parsed.error);
          }
          return toolCall;
        });
      }

      completed = toolCalls.length === 0 && reaskWanted === undefined;
      const response = res.response as { modelId?: string } | undefined;
      return {
        text: stepText,
        ...(stepReasoning ? { reasoning: stepReasoning } : {}),
        toolCalls,
        usage: {
          inputTokens: stepInputTokens,
          outputTokens: stepOutputTokens,
          ...(inShaped?.cacheRead !== undefined
            ? { cacheReadTokens: inShaped.cacheRead }
            : {}),
          ...(inShaped?.cacheWrite !== undefined
            ? { cacheWriteTokens: inShaped.cacheWrite }
            : {}),
          ...(outShaped?.reasoning !== undefined
            ? { reasoningTokens: outShaped.reasoning }
            : {}),
        },
        rawStopReason: stepFinishReason,
        ...(typeof response?.modelId === "string"
          ? { model: response.modelId }
          : {}),
        // The span shows what the provider sent: arguments in their raw form
        // (a string that is not valid JSON explains the refusal that follows)
        // and calls a re-ask returned but that were not run.
        observedToolCalls: calls.map((call) => ({
          id: String(call.toolCallId ?? ""),
          name: String(call.toolName ?? ""),
          args: call.input as SpanContent,
        })),
        raw: parts,
      };
    },

    // The engine's one retry is the re-ask: it consumes a step, as it did.
    isMalformedStep: () => reaskWanted !== undefined,
    buildMalformedRetryNote: (conversation) => {
      reasked = true;
      reaskPending = true;
      preReask = { text, finishReason, rawFinishReason, reasoning };
      conversation.push({ role: "assistant", content: reaskWanted ?? [] });
      reaskWanted = undefined;
      return conversation;
    },

    // Tool turns go back in the message-builder shape each provider's own
    // conversion already round-trips: an assistant message of tool-call
    // parts, then one tool message of tool-result parts.
    buildToolResultMessages: (conversation, stepResult, toolResults, step) => {
      conversation.push({ role: "assistant", content: stepResult.raw });
      const resultParts: Array<Record<string, unknown>> = [];
      for (const result of toolResults) {
        toolExecutionSummaries.push({
          toolCallId: result.id,
          toolName: result.name,
          input: result.args,
          ...(result.error !== undefined
            ? { error: result.error }
            : { output: result.output }),
          startTime: result.startTime ?? new Date(),
          endTime: result.endTime ?? new Date(),
          stepIndex: step,
        });
        resultParts.push({
          type: "tool-result",
          toolCallId: result.id,
          output: result.output,
        });
        currentRecord?.toolResults.push({
          toolName: result.name,
          toolCallId: result.id,
          output: result.output,
        });
      }
      conversation.push({ role: "tool", content: resultParts });
      // The last allowed step's tools ran. A cancel that interrupted them did
      // not let the turn run to its end, so it still throws.
      completed = step + 1 >= args.maxSteps && !args.abortSignal?.aborted;
      return conversation;
    },

    mapFinishReason: () => finishReason,
  };

  const { resultPromise } = runAgenticLoop(adapter, args.conversation, {
    ...(args.abortSignal ? { abortSignal: args.abortSignal } : {}),
    operation: "generate",
    // No engine deadline: each executor above applies the caller's own cap,
    // and none when the caller set none.
    toolTimeoutMs: null,
  });
  try {
    const result = await resultPromise;
    // The engine ends a cancelled turn quietly; generate() throws it, unless
    // the turn had already run to its end when the signal fired.
    if (result.aborted && !completed) {
      args.abortSignal?.throwIfAborted();
    }
  } catch (stepError) {
    // A re-ask that failed because the turn was cancelled is a cancelled
    // turn: only an ordinary failure falls back to the earlier result.
    if (!reaskFailed || !preReask || args.abortSignal?.aborted) {
      throw stepError;
    }
    logger.warn(
      "toolChoice: none re-ask failed; returning the original result",
      {
        error:
          stepError instanceof Error ? stepError.message : String(stepError),
      },
    );
    text = preReask.text;
    finishReason = preReask.finishReason;
    rawFinishReason = preReask.rawFinishReason;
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
