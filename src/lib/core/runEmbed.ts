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
  const vectors = await execute();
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
  yield* vectorEvents(
    async () =>
      options.texts !== undefined
        ? provider.embedMany(options.texts, options.model)
        : [await provider.embed(options.input, options.model)],
    options.abortSignal,
  );
}
