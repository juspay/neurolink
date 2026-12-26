import type {
  DecisionOptions,
  DecisionResult,
  RunAdapter,
  RunAnswerEvent,
  RunExecution,
} from "../types/index.js";

async function decisionAnswer(
  options: DecisionOptions,
  execute: RunExecution["decide"],
): Promise<RunAnswerEvent> {
  return { type: "answer", result: await execute(options) };
}

export async function decideLegacy(
  options: DecisionOptions,
  execute: RunExecution["decide"],
): Promise<DecisionResult> {
  // Legacy callers keep the provider's own cancellation and error semantics.
  const answer = await decisionAnswer(options, execute);
  return answer.result;
}

export async function* runDecide(
  options: DecisionOptions,
  execute: RunExecution["decide"],
): RunAdapter<"decide"> {
  const answer = await decisionAnswer(options, execute);
  options.signal?.throwIfAborted();
  yield answer;
  options.signal?.throwIfAborted();
  const { inputTokens: input, outputTokens: output } = answer.result.usage;
  yield {
    type: "usage",
    usage: { input, output, total: input + output },
  };
}
