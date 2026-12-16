import { releaseIterator } from "../../utils/streamCancellation.js";

/** Stop waiting for live audio on abort, even when its next frame never arrives. */
export async function* abortableFrames<T>(
  frames: AsyncIterable<T>,
  signal?: AbortSignal,
): AsyncGenerator<T> {
  if (!signal) {
    yield* frames;
    return;
  }
  const iterator = frames[Symbol.asyncIterator]();
  let completed = false;
  let cancelRead: (() => void) | undefined;
  const onAbort = () => cancelRead?.();
  signal.addEventListener("abort", onAbort, { once: true });
  try {
    while (!signal.aborted) {
      const cancelled = new Promise<IteratorResult<T>>((resolve) => {
        cancelRead = () => resolve({ done: true, value: undefined });
      });
      const next = await Promise.race([iterator.next(), cancelled]);
      cancelRead = undefined;
      if (next.done || signal.aborted) {
        completed = next.done === true && !signal.aborted;
        return;
      }
      yield next.value;
    }
  } finally {
    cancelRead = undefined;
    signal.removeEventListener("abort", onAbort);
    if (!completed) {
      releaseIterator(iterator);
    }
  }
}
