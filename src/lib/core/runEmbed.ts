import type {
  RunAdapter,
  RunEmbedOptions,
  RunExecution,
} from "../types/index.js";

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
  const vectors =
    options.texts !== undefined
      ? await provider.embedMany(options.texts, options.model)
      : [await provider.embed(options.input, options.model)];
  options.abortSignal?.throwIfAborted();
  yield { type: "vectors", vectors };
}
