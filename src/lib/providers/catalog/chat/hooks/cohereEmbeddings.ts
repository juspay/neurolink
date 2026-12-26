import { createProxyFetch } from "../../../../proxy/proxyFetch.js";
import type {
  CatalogChatProfile,
  EmbedCallOptions,
  EmbedInput,
  OpenAICompatConfig,
} from "../../../../types/index.js";
import { ProviderError } from "../../../../types/index.js";
import {
  composeAbortSignals,
  createTimeoutController,
} from "../../../../utils/timeout.js";
import { isFiniteEmbeddingVector } from "../../../embeddingResponseParsing.js";
import { stripTrailingSlash } from "../../../openaiChatCompletionsClient.js";
import { authHeaders } from "../../../rules/topicRules.js";

export function cohereEmbeddings(
  config: Required<Pick<OpenAICompatConfig, "baseURL" | "apiKey">>,
  models: CatalogChatProfile["models"],
  formatProviderError: (error: unknown) => Error,
) {
  function getDefaultEmbeddingModel(): string {
    if (!models.embeddingDefault) {
      throw new Error("Cohere chat profile requires an embedding default");
    }
    return models.embeddingDefault;
  }

  async function embed(
    input: string | EmbedInput,
    modelName?: string,
    callOptions?: EmbedCallOptions,
  ): Promise<number[]> {
    if (typeof input !== "string" && input.image) {
      throw new ProviderError(
        "cohere does not support image embeddings; provide text input",
        "cohere",
      );
    }
    const text = typeof input === "string" ? input : (input.text ?? "");
    const vectors = await embedMany([text], modelName, callOptions);
    if (!vectors[0]) {
      throw new ProviderError(
        "Cohere /v2/embed returned no embeddings.",
        "cohere",
      );
    }
    return vectors[0];
  }

  async function embedMany(
    texts: string[],
    modelName?: string,
    callOptions?: EmbedCallOptions,
  ): Promise<number[][]> {
    if (texts.length === 0) {
      return [];
    }
    const model = modelName ?? getDefaultEmbeddingModel();
    // Only chat uses the compatibility path.
    const baseUrl = stripTrailingSlash(
      config.baseURL.replace(/\/compatibility\/v\d+\/?$/, ""),
    );
    const url = `${baseUrl}/v2/embed`;
    const BATCH_SIZE = 96;
    const results: number[][] = [];
    const fetchImpl = createProxyFetch();
    const abortSignal = callOptions?.abortSignal;
    for (let i = 0; i < texts.length; i += BATCH_SIZE) {
      abortSignal?.throwIfAborted();
      const batch = texts.slice(i, i + BATCH_SIZE);
      const timeoutController = createTimeoutController(
        30_000,
        "cohere",
        "generate",
      );
      const requestSignal = composeAbortSignals(
        abortSignal,
        timeoutController?.controller.signal,
      );
      try {
        const response = await fetchImpl(url, {
          method: "POST",
          headers: {
            ...authHeaders("cohere", config.apiKey),
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            model,
            texts: batch,
            input_type: "search_document",
            embedding_types: ["float"],
          }),
          ...(requestSignal ? { signal: requestSignal } : {}),
        });
        if (!response.ok) {
          const body = await response.text().catch(() => "");
          throw formatProviderError(
            new Error(
              `Cohere /v2/embed failed: ${response.status} — ${body.slice(0, 500)}`,
            ),
          );
        }
        const json = (await response.json()) as {
          embeddings?: { float?: unknown } | unknown[];
        } | null;
        const embeddings = json?.embeddings;
        const floatVecs = Array.isArray(embeddings)
          ? embeddings
          : embeddings?.float;
        if (!Array.isArray(floatVecs) || floatVecs.length !== batch.length) {
          throw new ProviderError(
            `Cohere /v2/embed returned ${Array.isArray(floatVecs) ? floatVecs.length : 0} embeddings for ${batch.length} inputs.`,
            "cohere",
          );
        }
        if (!floatVecs.every(isFiniteEmbeddingVector)) {
          const index = floatVecs.findIndex((v) => !isFiniteEmbeddingVector(v));
          throw new ProviderError(
            `Cohere /v2/embed returned an invalid embedding at index ${index}: expected a nonempty array of finite numbers.`,
            "cohere",
          );
        }
        results.push(...floatVecs);
      } finally {
        timeoutController?.cleanup();
      }
    }
    return results;
  }

  return { getDefaultEmbeddingModel, embed, embedMany };
}
