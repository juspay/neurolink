import { raceWithAbort } from "../utils/async/withTimeout.js";
import { composeAbortSignalsScoped } from "../utils/timeout.js";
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
  options: object & { [liveSignal]?: AbortSignal },
): AbortSignal | undefined {
  return options[liveSignal];
}

/** The options without the run's signal, for what is handed to an engine. */
export function withoutTranscriptionSignal<T extends object>(
  options: T & { [liveSignal]?: AbortSignal },
): T {
  const copy = { ...options };
  delete copy[liveSignal];
  return copy;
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
  // `run()`'s signal and `options.abortSignal` are one cancel, joined here so
  // every check below reports the reason of whichever aborted first.
  const caller = composeAbortSignalsScoped(
    request.signal,
    request.options.abortSignal,
  );
  const signal = caller.signal;
  try {
    if (!request.stream) {
      signal?.throwIfAborted();
      // Racing only frees the caller: the signal goes in so the work stops too.
      const options = signal
        ? { ...request.options, [liveSignal]: signal }
        : request.options;
      const result = await raceWithAbort(
        transcribeLegacy(options, execute.transcribe),
        signal,
      ).catch((error: unknown) => {
        signal?.throwIfAborted();
        throw error;
      });
      signal?.throwIfAborted();
      yield { type: "transcript", stream: false, result };
      return;
    }

    const options = signal
      ? { ...request.options, [liveSignal]: signal }
      : request.options;
    const events = transcribeStreamLegacy(options, execute.transcribeStream);
    for await (const event of events) {
      signal?.throwIfAborted();
      if (event.type === "error" && !event.recoverable) {
        throw event;
      }
      yield { type: "transcript", stream: true, event };
      signal?.throwIfAborted();
    }
  } finally {
    caller.dispose();
  }
}
