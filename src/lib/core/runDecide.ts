import type {
  DecisionOptions,
  DecisionResult,
  RunAdapter,
  RunExecution,
} from "../types/index.js";

export function decideLegacy(
  options: DecisionOptions,
  execute: RunExecution["decide"],
): Promise<DecisionResult> {
  return execute(options);
}

export async function* runDecide(
  options: DecisionOptions,
  execute: RunExecution["decide"],
): RunAdapter<"decide"> {
  const result = await execute(options);
  options.signal?.throwIfAborted();
  yield { type: "answer", result };
  options.signal?.throwIfAborted();
  const { inputTokens: input, outputTokens: output } = result.usage;
  yield {
    type: "usage",
    usage: { input, output, total: input + output },
  };
}
