import { raceWithAbort } from "../utils/async/withTimeout.js";
import type {
  RunAdapter,
  RunExecution,
  RunTranscribeRequest,
  TranscribeOptions,
  TranscribeResult,
  TranscribeStreamEvent,
  TranscribeStreamOptions,
} from "../types/index.js";

// Keep cancellation out of the string-keyed options forwarded to STT engines.
const liveSignal = Symbol("transcription signal");

export function transcriptionSignal(
  options: TranscribeStreamOptions & { [liveSignal]?: AbortSignal },
): AbortSignal | undefined {
  return options[liveSignal];
}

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
  request.signal?.throwIfAborted();
  if (!request.stream) {
    const signal = request.signal;
    const result = await raceWithAbort(
      transcribeLegacy(request.options, execute.transcribe),
      signal,
    ).catch((error: unknown) => {
      signal?.throwIfAborted();
      throw error;
    });
    request.signal?.throwIfAborted();
    yield { type: "transcript", stream: false, result };
    return;
  }

  const options = request.signal
    ? { ...request.options, [liveSignal]: request.signal }
    : request.options;
  const events = transcribeStreamLegacy(options, execute.transcribeStream);
  for await (const event of events) {
    request.signal?.throwIfAborted();
    if (event.type === "error" && !event.recoverable) {
      throw event;
    }
    yield { type: "transcript", stream: true, event };
    request.signal?.throwIfAborted();
  }
}
