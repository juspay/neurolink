import { createProxyFetch } from "../../../../proxy/proxyFetch.js";
import type {
  CatalogChatProfile,
  EmbedCallOptions,
  EmbedInput,
} from "../../../../types/index.js";
import { ProviderError } from "../../../../types/index.js";
import { logger } from "../../../../utils/logger.js";
import {
  composeAbortSignals,
  createTimeoutController,
} from "../../../../utils/timeout.js";
import { stripTrailingSlash } from "../../../openaiChatCompletionsClient.js";

const EMBEDDINGS_TIMEOUT_MS = 30_000;

/** Bind the native embedding operations to the runner's resolved transport. */
export function createOllamaEmbeddings(
  profile: CatalogChatProfile,
  baseURL: string,
  getAuthHeaders: () => Record<string, string>,
  formatProviderError: (error: unknown) => Error,
) {
  const { id: providerName, models } = profile;
  const { embeddingDefault, embeddingEnv } = models;
  if (!embeddingDefault || !embeddingEnv) {
    throw new Error(
      "Ollama embeddings require a default model and model environment variable",
    );
  }
  const resolveModel = (modelName?: string): string =>
    modelName || process.env[embeddingEnv] || embeddingDefault;

  // A missing row would pair subsequent texts with the wrong vectors.
  function requireEmbeddings(
    rows: Array<number[] | undefined>,
    inputCount: number,
    modelName: string,
  ): number[][] {
    if (rows.length !== inputCount) {
      logger.error("Embedding response held the wrong number of vectors", {
        provider: providerName,
        model: modelName,
        expected: inputCount,
        received: rows.length,
      });
      throw new ProviderError(
        `Embedding response held ${rows.length} vectors for ${inputCount} texts`,
        providerName,
      );
    }
    return rows.map((values, index) => {
      if (!values || values.length === 0) {
        logger.error("Embedding returned no values", {
          provider: providerName,
          model: modelName,
          index,
        });
        throw new ProviderError(
          `Embedding for the text at index ${index} came back without values`,
          providerName,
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
      EMBEDDINGS_TIMEOUT_MS,
      providerName,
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
          ...getAuthHeaders(),
        },
        body: JSON.stringify({
          model: modelName,
          input: input.length === 1 ? input[0] : input,
        }),
        ...(requestSignal ? { signal: requestSignal } : {}),
      });
      if (!res.ok) {
        const bodyText = await res.text().catch(() => "");
        // A reverse proxy can return an HTML or plain-text error page.
        let parsed: { error?: { message?: string } } | undefined;
        if (bodyText) {
          try {
            parsed = JSON.parse(bodyText) as { error?: { message?: string } };
          } catch {
            parsed = undefined;
          }
        }
        throw formatProviderError(
          new Error(
            parsed?.error?.message ||
              `Ollama ${operation} failed with status ${res.status}`,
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
          `Ollama ${operation} returned no embeddings`,
          providerName,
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
          `${providerName} does not support image embeddings; provide text input`,
          providerName,
        );
      }
      const text = typeof input === "string" ? input : (input.text ?? "");
      const model = resolveModel(modelName);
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
      const model = resolveModel(modelName);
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
