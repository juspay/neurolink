import { createProxyFetch } from "../../../../proxy/proxyFetch.js";
import {
  ProviderError,
  type CatalogChatProfile,
  type EmbedCallOptions,
  type EmbedInput,
} from "../../../../types/index.js";
import { logger } from "../../../../utils/logger.js";
import {
  composeAbortSignals,
  createTimeoutController,
} from "../../../../utils/timeout.js";
import { stripTrailingSlash } from "../../../openaiChatCompletionsClient.js";
import { authHeaders } from "../../../rules/topicRules.js";

export function createLiteLLMEmbeddings(
  baseURL: string,
  apiKey: string,
  models: CatalogChatProfile["models"],
  formatProviderError: (error: unknown) => Error,
) {
  function resolveEmbeddingModel(modelName?: string): string {
    const selected =
      modelName ||
      (models.embeddingEnv && process.env[models.embeddingEnv]) ||
      models.embeddingDefault;
    if (!selected) {
      throw new ProviderError("Missing LiteLLM embedding model", "litellm");
    }
    return selected;
  }

  function requireEmbeddings(
    rows: Array<number[] | undefined>,
    inputCount: number,
    modelName: string,
  ): number[][] {
    if (rows.length !== inputCount) {
      logger.error("Embedding response held the wrong number of vectors", {
        provider: "litellm",
        model: modelName,
        expected: inputCount,
        received: rows.length,
      });
      throw new ProviderError(
        `Embedding response held ${rows.length} vectors for ${inputCount} texts`,
        "litellm",
      );
    }
    return rows.map((values, index) => {
      if (!values || values.length === 0) {
        logger.error("Embedding returned no values", {
          provider: "litellm",
          model: modelName,
          index,
        });
        throw new ProviderError(
          `Embedding for the text at index ${index} came back without values`,
          "litellm",
        );
      }
      if (!values.every((value) => Number.isFinite(value))) {
        logger.error("Embedding held a non-numeric value", {
          provider: "litellm",
          model: modelName,
          index,
        });
        throw new ProviderError(
          `Embedding for the text at index ${index} held a non-numeric value`,
          "litellm",
        );
      }
      return values;
    });
  }

  async function callEmbeddings(
    modelName: string,
    input: string[],
    operation: "embed" | "embedMany",
    abortSignal?: AbortSignal,
  ): Promise<Array<number[] | undefined>> {
    abortSignal?.throwIfAborted();
    const url = `${stripTrailingSlash(baseURL)}/embeddings`;
    const fetchImpl = createProxyFetch();
    const timeoutController = createTimeoutController(
      30_000,
      "litellm",
      "generate",
    );
    const requestSignal = composeAbortSignals(
      abortSignal,
      timeoutController?.controller.signal,
    );
    try {
      const res = await fetchImpl(url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...authHeaders("litellm", apiKey),
        },
        body: JSON.stringify({
          model: modelName,
          input: input.length === 1 ? input[0] : input,
        }),
        ...(requestSignal ? { signal: requestSignal } : {}),
      });
      if (!res.ok) {
        const parsed = (await res.json().catch(() => undefined)) as
          | { error?: { message?: string } }
          | undefined;
        throw formatProviderError(
          new Error(
            parsed?.error?.message ||
              `LiteLLM ${operation} failed with status ${res.status}`,
          ),
        );
      }
      const json = (await res.json()) as {
        data?: Array<{ embedding?: number[] }>;
      };
      const rows = (json.data ?? []).map((row) =>
        Array.isArray(row.embedding) ? row.embedding : undefined,
      );
      if (rows.length === 0) {
        throw new ProviderError(
          `LiteLLM ${operation} returned no embeddings`,
          "litellm",
        );
      }
      return rows;
    } finally {
      timeoutController?.cleanup();
    }
  }

  return {
    async embed(
      input: string | EmbedInput,
      modelName?: string,
      callOptions?: EmbedCallOptions,
    ): Promise<number[]> {
      if (typeof input !== "string" && input.image) {
        throw new ProviderError(
          "litellm does not support image embeddings; provide text input",
          "litellm",
        );
      }
      const text = typeof input === "string" ? input : (input.text ?? "");
      const model = resolveEmbeddingModel(modelName);
      const rows = await callEmbeddings(
        model,
        [text],
        "embed",
        callOptions?.abortSignal,
      );
      const [embedding] = requireEmbeddings(rows, 1, model);
      return embedding;
    },
    async embedMany(
      texts: string[],
      modelName?: string,
      callOptions?: EmbedCallOptions,
    ): Promise<number[][]> {
      const model = resolveEmbeddingModel(modelName);
      const rows = await callEmbeddings(
        model,
        texts,
        "embedMany",
        callOptions?.abortSignal,
      );
      return requireEmbeddings(rows, texts.length, model);
    },
  };
}
