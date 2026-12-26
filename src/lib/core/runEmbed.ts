import { raceWithAbort } from "../utils/async/withTimeout.js";
import type {
  RunAdapter,
  RunEmbedOptions,
  RunExecution,
  RunVectorsEvent,
} from "../types/index.js";

async function* vectorEvents(
  execute: () => Promise<number[][]>,
  signal?: AbortSignal,
): AsyncGenerator<RunVectorsEvent> {
  // Race the call so an abort ends the run at once, whatever the provider
  // does with the signal; restore the caller's own reason.
  const vectors = await raceWithAbort(execute(), signal).catch(
    (error: unknown) => {
      signal?.throwIfAborted();
      throw error;
    },
  );
  signal?.throwIfAborted();
  yield { type: "vectors", vectors };
}

/** Keep native validation and batching inside the provider callback. */
export async function collectEmbeddings(
  execute: () => Promise<number[][]>,
): Promise<number[][]> {
  for await (const event of vectorEvents(execute)) {
    return event.vectors;
  }
  throw new Error("Embedding execution ended without vectors");
}

export async function collectEmbedding(
  execute: () => Promise<number[]>,
): Promise<number[]> {
  const vectors = await collectEmbeddings(async () => [await execute()]);
  return vectors[0];
}

export async function* runEmbed(
  options: RunEmbedOptions,
  getProvider: RunExecution["embeddingProvider"],
): RunAdapter<"embed"> {
  if (
    !options.provider ||
    (options.input === undefined) === (options.texts === undefined)
  ) {
    throw new TypeError(
      "Embedding requires a provider and either input or texts",
    );
  }
  if (
    options.texts !== undefined &&
    (!Array.isArray(options.texts) ||
      !options.texts.every((text) => typeof text === "string"))
  ) {
    throw new TypeError("Embedding texts must be an array of strings");
  }
  const provider = await getProvider(options);
  options.abortSignal?.throwIfAborted();
  const callOptions = { abortSignal: options.abortSignal };
  yield* vectorEvents(
    async () =>
      options.texts !== undefined
        ? provider.embedMany(options.texts, options.model, callOptions)
        : [await provider.embed(options.input, options.model, callOptions)],
    options.abortSignal,
  );
}
