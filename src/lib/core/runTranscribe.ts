import type {
  RunAdapter,
  RunExecution,
  RunTranscribeRequest,
  TranscribeOptions,
  TranscribeResult,
  TranscribeStreamEvent,
  TranscribeStreamOptions,
} from "../types/index.js";

export function transcribeLegacy(
  options: TranscribeOptions,
  execute: RunExecution["transcribe"],
): Promise<TranscribeResult> {
  return execute(options);
}

export function transcribeStreamLegacy(
  options: TranscribeStreamOptions,
  execute: RunExecution["transcribeStream"],
): AsyncIterable<TranscribeStreamEvent> {
  return execute(options);
}

export async function* runTranscribe(
  request: RunTranscribeRequest,
  execute: Pick<RunExecution, "transcribe" | "transcribeStream">,
): RunAdapter<"transcribe"> {
  if (!request.stream) {
    const result = await execute.transcribe(request.options);
    request.signal?.throwIfAborted();
    yield { type: "transcript", stream: false, result };
    return;
  }

  for await (const event of execute.transcribeStream({
    ...request.options,
    signal: request.signal ?? request.options.signal,
  })) {
    request.signal?.throwIfAborted();
    if (event.type === "error" && !event.recoverable) {
      throw event;
    }
    yield { type: "transcript", stream: true, event };
    request.signal?.throwIfAborted();
  }
}
