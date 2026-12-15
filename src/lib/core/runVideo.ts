import type {
  EnhancedGenerateResult,
  GenerateResult,
  RunAdapter,
  RunExecution,
  RunProviderMediaExecution,
  RunRequestEvent,
  RunVideoOptions,
  TextGenerationOptions,
} from "../types/index.js";
import { raceWithAbort } from "../utils/async/withTimeout.js";

// Director transitions historically ignore the clip signal on generate().
// Only tagged runs opt into cancellation across the entire pipeline.
const runSignals = new WeakSet<AbortSignal>();

export function videoRunSignal(
  signal: AbortSignal | undefined,
): AbortSignal | undefined {
  return signal && runSignals.has(signal) ? signal : undefined;
}

export function videoRunIterator(
  options: RunVideoOptions,
  start: (call: RunVideoOptions) => AsyncGenerator<RunRequestEvent>,
): AsyncGenerator<RunRequestEvent> {
  const closed = new AbortController();

  async function* events(): AsyncGenerator<RunRequestEvent> {
    const signals = [closed.signal];
    if (options.abortSignal) {
      signals.push(options.abortSignal);
    }
    const scoped = options.output?.video?.abortSignal;
    if (scoped) {
      signals.push(scoped);
    }
    const abortSignal = AbortSignal.any(signals);
    runSignals.add(abortSignal);
    const call: RunVideoOptions = {
      ...options,
      abortSignal,
      output: {
        ...options.output,
        video: { ...options.output?.video, abortSignal },
      },
    };
    for await (const event of start(call)) {
      if (closed.signal.aborted) {
        return;
      }
      yield event;
    }
  }

  // Native async generators queue return() behind an outstanding next().
  // Signal the render before joining that queue.
  const iterator = events();
  const finish = iterator.return.bind(iterator);
  const fail = iterator.throw.bind(iterator);
  iterator.return = (value) => {
    closed.abort();
    return finish(value);
  };
  iterator.throw = (error) => {
    closed.abort(error);
    return fail(error);
  };
  return iterator;
}

export function videoLegacy(
  options: TextGenerationOptions,
  startTime: number,
  execute: RunProviderMediaExecution,
): Promise<EnhancedGenerateResult> {
  return execute(options, startTime);
}

export async function* runVideo(
  options: RunVideoOptions,
  execute: RunExecution["generate"],
): RunAdapter<"video", GenerateResult> {
  if (options.output?.mode !== "video") {
    throw new TypeError("Video generation requires output.mode video");
  }
  const signal = options.abortSignal;
  signal?.throwIfAborted();
  const result = await raceWithAbort(execute(options), signal).catch(
    (error: unknown) => {
      signal?.throwIfAborted();
      throw error;
    },
  );
  signal?.throwIfAborted();
  if (!result.video) {
    throw new Error("Video generation returned no video");
  }
  yield { type: "media", kind: "video", video: result.video, result };
  return result;
}
