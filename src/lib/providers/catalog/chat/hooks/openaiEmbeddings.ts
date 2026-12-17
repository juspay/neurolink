import { createProxyFetch } from "../../../../proxy/proxyFetch.js";
import type {
  CatalogChatProfile,
  EmbedCallOptions,
  EmbedInput,
  OpenAICompatConfig,
} from "../../../../types/index.js";
import { ProviderError } from "../../../../types/index.js";
import { logger } from "../../../../utils/logger.js";
import {
  composeAbortSignals,
  createTimeoutController,
} from "../../../../utils/timeout.js";
import { stripTrailingSlash } from "../../../openaiChatCompletionsClient.js";
import { authHeaders } from "../../../rules/topicRules.js";

export function openaiEmbeddings(
  config: Required<Pick<OpenAICompatConfig, "baseURL" | "apiKey">>,
  models: CatalogChatProfile["models"],
  handleProviderError: (error: unknown) => Error,
) {
  function getDefaultEmbeddingModel(): string {
    const model =
      (models.embeddingEnv && process.env[models.embeddingEnv]) ||
      models.embeddingDefault;
    if (!model) {
      throw new Error("OpenAI chat profile requires an embedding default");
    }
    return model;
  }

  async function callEmbeddings(
    modelName: string,
    input: string[],
    operation: "embed" | "embedMany",
    abortSignal?: AbortSignal,
  ): Promise<Array<number[] | undefined>> {
    abortSignal?.throwIfAborted();
    const url = `${stripTrailingSlash(config.baseURL)}/embeddings`;
    const fetchImpl = createProxyFetch();
    const timeoutController = createTimeoutController(
      30_000,
      "openai",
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
          ...authHeaders("openai", config.apiKey),
        },
        body: JSON.stringify({
          model: modelName,
          input: input.length === 1 ? input[0] : input,
        }),
        ...(requestSignal ? { signal: requestSignal } : {}),
      });
      if (!res.ok) {
        const bodyText = await res.text().catch(() => "");
        let message = `OpenAI ${operation} failed with status ${res.status}`;
        let errorType: string | undefined;
        if (bodyText) {
          try {
            const parsed = JSON.parse(bodyText) as {
              error?: { message?: string; type?: string };
            };
            if (parsed.error?.message) {
              message = parsed.error.message;
            }
            errorType = parsed.error?.type;
          } catch {
            // Keep the status-based message for non-JSON errors.
          }
        }
        throw Object.assign(new Error(message), {
          status: res.status,
          type: errorType,
        });
      }
      const json = (await res.json()) as {
        data?: Array<{ embedding?: number[] }>;
      };
      const rows = (json.data ?? []).map((row) =>
        Array.isArray(row.embedding) ? row.embedding : undefined,
      );
      if (rows.length === 0) {
        throw new ProviderError(
          `OpenAI ${operation} returned no embeddings`,
          "openai",
        );
      }
      return rows;
    } finally {
      timeoutController?.cleanup();
    }
  }

  // Keep local response validation outside the provider error classifier.
  function requireEmbeddings(
    rows: Array<number[] | undefined>,
    inputCount: number,
    modelName: string,
  ): number[][] {
    if (rows.length !== inputCount) {
      logger.error("Embedding response held the wrong number of vectors", {
        model: modelName,
        expected: inputCount,
        received: rows.length,
      });
      throw new ProviderError(
        `Embedding response held ${rows.length} vectors for ${inputCount} texts`,
        "openai",
      );
    }
    return rows.map((values, index) => {
      if (!values || values.length === 0) {
        logger.error("Embedding returned no values", {
          model: modelName,
          index,
        });
        throw new ProviderError(
          `Embedding for the text at index ${index} came back without values`,
          "openai",
        );
      }
      return values;
    });
  }

  async function embed(
    input: string | EmbedInput,
    modelName?: string,
    callOptions?: EmbedCallOptions,
  ): Promise<number[]> {
    if (typeof input !== "string" && input.image) {
      throw new ProviderError(
        "openai does not support image embeddings; provide text input",
        "openai",
      );
    }
    const text = typeof input === "string" ? input : (input.text ?? "");
    const embeddingModelName = modelName || getDefaultEmbeddingModel();
    logger.debug("Generating embedding", {
      provider: "openai",
      model: embeddingModelName,
      textLength: text.length,
    });
    let rows: Array<number[] | undefined>;
    try {
      rows = await callEmbeddings(
        embeddingModelName,
        [text],
        "embed",
        callOptions?.abortSignal,
      );
    } catch (error) {
      logger.error("Embedding generation failed", {
        error: error instanceof Error ? error.message : String(error),
        model: embeddingModelName,
        textLength: text.length,
      });
      throw handleProviderError(error);
    }
    const [embedding] = requireEmbeddings(rows, 1, embeddingModelName);
    logger.debug("Embedding generated successfully", {
      provider: "openai",
      model: embeddingModelName,
      embeddingDimension: embedding.length,
    });
    return embedding;
  }

  async function embedMany(
    texts: string[],
    modelName?: string,
    callOptions?: EmbedCallOptions,
  ): Promise<number[][]> {
    const embeddingModelName = modelName || getDefaultEmbeddingModel();
    logger.debug("Generating batch embeddings", {
      provider: "openai",
      model: embeddingModelName,
      count: texts.length,
    });
    let rows: Array<number[] | undefined>;
    try {
      rows = await callEmbeddings(
        embeddingModelName,
        texts,
        "embedMany",
        callOptions?.abortSignal,
      );
    } catch (error) {
      logger.error("Batch embedding generation failed", {
        error: error instanceof Error ? error.message : String(error),
        model: embeddingModelName,
        count: texts.length,
      });
      throw handleProviderError(error);
    }
    const embeddings = requireEmbeddings(
      rows,
      texts.length,
      embeddingModelName,
    );
    logger.debug("Batch embeddings generated successfully", {
      provider: "openai",
      model: embeddingModelName,
      count: embeddings.length,
      embeddingDimension: embeddings[0]?.length,
    });
    return embeddings;
  }

  return { getDefaultEmbeddingModel, embed, embedMany };
}
