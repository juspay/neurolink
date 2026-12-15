/**
 * SageMaker Language Model Implementation
 *
 * This module implements the LanguageModel interface for Amazon SageMaker
 * integration with the Vercel AI SDK.
 */

import { createSageMakerDialect } from "./dialect.js";
import { SageMakerRuntimeClient } from "./client.js";
import { handleSageMakerError } from "./errors.js";
import type {
  ConnectivityResult,
  SageMakerAsLanguageModel,
  SageMakerConfig,
  SageMakerModelConfig,
  SageMakerOpenAIToolCall,
  UnknownRecord,
} from "../../types/index.js";
import { createAdaptiveSemaphore } from "./adaptive-semaphore.js";
import { logger } from "../../utils/logger.js";
import { isAbortError } from "../../utils/errorHandling.js";

/**
 * Base synthetic streaming delay in milliseconds for simulating real-time response
 * Can be configured via SAGEMAKER_BASE_STREAMING_DELAY_MS environment variable
 */
const BASE_SYNTHETIC_STREAMING_DELAY_MS = process.env
  .SAGEMAKER_BASE_STREAMING_DELAY_MS
  ? parseInt(process.env.SAGEMAKER_BASE_STREAMING_DELAY_MS, 10)
  : 50;

/**
 * Maximum synthetic streaming delay in milliseconds to prevent excessively slow streaming
 * Can be configured via SAGEMAKER_MAX_STREAMING_DELAY_MS environment variable
 */
const MAX_SYNTHETIC_STREAMING_DELAY_MS = process.env
  .SAGEMAKER_MAX_STREAMING_DELAY_MS
  ? parseInt(process.env.SAGEMAKER_MAX_STREAMING_DELAY_MS, 10)
  : 200;

/**
 * Calculate adaptive delay based on text size to avoid slow streaming for large texts
 * Smaller texts get longer delays for realistic feel, larger texts get shorter delays for performance
 */
function calculateAdaptiveDelay(
  textLength: number,
  chunkCount: number,
): number {
  // Base calculation: smaller delay for larger texts
  const adaptiveDelay = Math.max(
    10, // Minimum 10ms delay
    Math.min(
      MAX_SYNTHETIC_STREAMING_DELAY_MS,
      BASE_SYNTHETIC_STREAMING_DELAY_MS * (1000 / Math.max(textLength, 100)),
    ),
  );

  // Further reduce delay if there are many chunks to process
  if (chunkCount > 20) {
    return Math.max(10, adaptiveDelay * 0.5); // Half delay for many chunks
  } else if (chunkCount > 10) {
    return Math.max(15, adaptiveDelay * 0.7); // Reduced delay for moderate chunks
  }

  return adaptiveDelay;
}

/**
 * Create an async iterator for text chunks with adaptive delay between chunks
 * Used for synthetic streaming simulation with performance optimization for large texts
 */
async function* createTextChunkIterator(text?: string): AsyncGenerator<string> {
  if (!text) {
    return; // No text to emit
  }

  const words = text.split(/\s+/);
  const chunkSize = Math.max(1, Math.floor(words.length / 10));
  const totalChunks = Math.ceil(words.length / chunkSize);

  // Calculate adaptive delay based on text size and chunk count
  const adaptiveDelay = calculateAdaptiveDelay(text.length, totalChunks);

  for (let i = 0; i < words.length; i += chunkSize) {
    const chunk = words.slice(i, i + chunkSize).join(" ");
    const deltaText = i === 0 ? chunk : " " + chunk;

    // Add adaptive delay between chunks for realistic streaming simulation
    // Delay is shorter for larger texts to improve performance
    if (i > 0) {
      await new Promise((resolve) => setTimeout(resolve, adaptiveDelay));
    }

    yield deltaText;
  }
}

/**
 * Batch processing concurrency constants
 */
const DEFAULT_INITIAL_CONCURRENCY = 5;
const DEFAULT_MAX_CONCURRENCY = 10;
const DEFAULT_MIN_CONCURRENCY = 1;

/**
 * SageMaker Language Model implementing LanguageModel interface
 *
 * Token Limit Behavior:
 * - When maxTokens is undefined, SageMaker uses the model's default token limits
 * - When maxTokens is specified, it sets max_new_tokens parameter explicitly
 * - This aligns with the unlimited-by-default token policy across all providers
 */
export class SageMakerLanguageModel implements SageMakerAsLanguageModel {
  /**
   * Specification version for the AI SDK LanguageModel interface.
   * Uses "v2" for structural compatibility with AI SDK v6's `LanguageModelV2`.
   * The AI SDK checks this field to determine which interface version to use.
   */
  readonly specificationVersion = "v2" as const;
  readonly provider = "sagemaker";
  readonly modelId: string;
  readonly supportsStreaming = true;
  readonly defaultObjectGenerationMode = "json" as const;

  /**
   * Supported URL patterns by media type.
   * SageMaker endpoints do not natively download URLs, so this is empty.
   * Required by the LanguageModelV2 interface.
   */
  readonly supportedUrls: Record<string, RegExp[]> = {};

  private client: SageMakerRuntimeClient;
  private config: SageMakerConfig;
  private modelConfig: SageMakerModelConfig;

  constructor(
    modelId: string,
    config: SageMakerConfig,
    modelConfig: SageMakerModelConfig,
  ) {
    this.modelId = modelId;
    this.config = config;
    this.modelConfig = modelConfig;
    this.client = new SageMakerRuntimeClient(config);

    logger.debug("SageMaker Language Model initialized", {
      modelId: this.modelId,
      endpointName: this.modelConfig.endpointName,
      provider: this.provider,
      specificationVersion: this.specificationVersion,
    });
  }

  /**
   * Generate text synchronously using SageMaker endpoint
   */
  async doGenerate(options: Record<string, unknown>): Promise<{
    text?: string;
    reasoning?:
      | string
      | Array<
          | { type: "text"; text: string; signature?: string }
          | { type: "redacted"; data: string }
        >;
    files?: Array<{ data: string | Uint8Array; mimeType: string }>;
    logprobs?: Array<{
      token: string;
      logprob: number;
      topLogprobs: Array<{ token: string; logprob: number }>;
    }>;
    usage: {
      inputTokens: number;
      outputTokens: number;
      totalTokens?: number;
    };
    finishReason:
      | "stop"
      | "length"
      | "content-filter"
      | "tool-calls"
      | "error"
      | "unknown";
    warnings?: Array<{
      type: "other";
      message: string;
    }>;
    rawCall: {
      rawPrompt: unknown;
      rawSettings: Record<string, unknown>;
    };
    rawResponse?: {
      headers?: Record<string, string>;
    };
    request?: {
      body?: string;
    };
  }> {
    const startTime = Date.now();

    try {
      const dialect = createSageMakerDialect(
        this.provider,
        this.modelId,
        "generate",
        options,
        this.modelConfig,
      );
      if (dialect.mode !== "json") {
        throw new Error("Invalid SageMaker generate transport");
      }
      const { request: sagemakerRequest } = dialect;

      const response = await this.client.invokeEndpoint(
        dialect.buildCommandInput(),
      );
      const { generatedText, toolCalls, usage, finishReason } =
        dialect.readResponse(response);

      const duration = Date.now() - startTime;
      logger.debug("SageMaker doGenerate completed", {
        duration,
        outputLength: generatedText.length,
        usage,
        toolCallsCount: toolCalls?.length || 0,
        finishReason,
      });

      const result: {
        text?: string;
        reasoning?:
          | string
          | Array<
              | { type: "text"; text: string; signature?: string }
              | { type: "redacted"; data: string }
            >;
        files?: Array<{ data: string | Uint8Array; mimeType: string }>;
        logprobs?: Array<{
          token: string;
          logprob: number;
          topLogprobs: Array<{ token: string; logprob: number }>;
        }>;
        usage: {
          inputTokens: number;
          outputTokens: number;
          totalTokens?: number;
        };
        finishReason:
          | "stop"
          | "length"
          | "content-filter"
          | "tool-calls"
          | "error"
          | "unknown";
        warnings?: Array<{ type: "other"; message: string }>;
        rawCall: { rawPrompt: unknown; rawSettings: Record<string, unknown> };
        rawResponse?: { headers?: Record<string, string> };
        request?: { body?: string };
        toolCalls?: SageMakerOpenAIToolCall[];
        object?: unknown;
      } = {
        text: generatedText,
        usage: {
          inputTokens: usage.promptTokens,
          outputTokens: usage.completionTokens,
          totalTokens: usage.total,
        },
        finishReason,
        rawCall: {
          rawPrompt: options.prompt,
          rawSettings: {
            maxTokens: options.maxTokens,
            temperature: options.temperature,
            topP: options.topP,
            endpointName: this.modelConfig.endpointName,
          },
        },
        rawResponse: {
          headers: {
            "content-type": response.ContentType || "application/json",
            "invoked-variant": response.InvokedProductionVariant || "",
          },
        },
        request: {
          body: JSON.stringify(sagemakerRequest),
        },
      };

      // Add tool calls to result if present
      if (toolCalls && toolCalls.length > 0) {
        result.toolCalls = toolCalls;
      }

      // Add structured data if response format was specified (Phase 4)
      const responseFormat = (sagemakerRequest as UnknownRecord)
        .response_format;
      if (
        responseFormat &&
        ((responseFormat as UnknownRecord).type === "json_object" ||
          (responseFormat as UnknownRecord).type === "json_schema")
      ) {
        try {
          const parsedData = JSON.parse(generatedText);
          result.object = parsedData;

          logger.debug("Extracted structured data from response", {
            responseFormat: (responseFormat as UnknownRecord).type,
            hasObject: !!result.object,
          });
        } catch (parseError) {
          logger.warn("Failed to parse structured response as JSON", {
            error:
              parseError instanceof Error
                ? parseError.message
                : String(parseError),
            responseText: generatedText.substring(0, 200),
          });
          // Keep the text response as fallback
        }
      }

      return result;
    } catch (error) {
      const duration = Date.now() - startTime;
      logger.error("SageMaker doGenerate failed", {
        duration,
        error: error instanceof Error ? error.message : String(error),
      });

      // An abort is not a provider failure: wrapping it here would restore
      // the fabricated 500 the client guard just avoided.
      if (isAbortError(error)) {
        throw error;
      }
      throw handleSageMakerError(error, this.modelConfig.endpointName);
    }
  }

  /**
   * Generate text with streaming using SageMaker endpoint
   */
  async doStream(options: Record<string, unknown>): Promise<{
    stream: ReadableStream<Record<string, unknown>>;
    rawCall: {
      rawPrompt: unknown;
      rawSettings: Record<string, unknown>;
    };
    rawResponse?: {
      headers?: Record<string, string>;
    };
    request?: {
      body?: string;
    };
    warnings?: Array<{
      type: "other";
      message: string;
    }>;
  }> {
    try {
      const dialect = createSageMakerDialect(
        this.provider,
        this.modelId,
        "stream",
        options,
        this.modelConfig,
      );
      if (dialect.mode !== "stream-or-synthetic") {
        throw new Error("Invalid SageMaker stream transport");
      }
      const { request: sagemakerRequest } = dialect;

      logger.debug("Attempting streaming generation", {
        endpointName: this.modelConfig.endpointName,
        hasStreamingFlag: true,
      });

      try {
        const response = await this.client.invokeEndpointWithStreaming(
          dialect.buildCommandInput(),
        );
        const stream = await dialect.readResponse(response.Body, this.config);

        return {
          stream: stream as ReadableStream<Record<string, unknown>>,
          rawCall: {
            rawPrompt: sagemakerRequest,
            rawSettings: this.modelConfig,
          },
          rawResponse: {
            headers: {
              "Content-Type": response.ContentType || "application/json",
              "X-Invoked-Production-Variant":
                response.InvokedProductionVariant || "unknown",
            },
          },
        };
      } catch (streamingError) {
        // A cancelled turn is not a missing capability. This fallback exists
        // for endpoints that cannot stream; re-issuing doGenerate() here with
        // the same already-aborted signal only adds a wasted call and a
        // misleading warning before the abort surfaces anyway.
        if (isAbortError(streamingError)) {
          throw streamingError;
        }

        logger.warn("Streaming failed, falling back to non-streaming", {
          endpointName: this.modelConfig.endpointName,
          error:
            streamingError instanceof Error
              ? streamingError.message
              : String(streamingError),
        });

        // Fallback: Generate normally and create synthetic stream
        const result = await this.doGenerate(options);

        // Create synthetic stream from complete result using async iterator pattern
        const syntheticStream = new ReadableStream<Record<string, unknown>>({
          async start(controller) {
            try {
              // Create async iterator for text chunks
              const textChunks = createTextChunkIterator(result.text);

              // Process chunks with async iterator pattern
              for await (const deltaText of textChunks) {
                controller.enqueue({
                  type: "text-delta",
                  textDelta: deltaText,
                });
              }

              // Emit completion
              controller.enqueue({
                type: "finish",
                finishReason: result.finishReason as
                  | "stop"
                  | "length"
                  | "content-filter"
                  | "tool-calls"
                  | "error"
                  | "unknown",
                usage: result.usage,
              });
              controller.close();
            } catch (error) {
              controller.error(error);
            }
          },
        });

        return {
          stream: syntheticStream,
          rawCall: result.rawCall,
          rawResponse: result.rawResponse,
          request: result.request,
          warnings: [
            ...(result.warnings || []),
            {
              type: "other" as const,
              message: "Streaming not supported, using synthetic stream",
            },
          ],
        };
      }
    } catch (error) {
      logger.error("SageMaker doStream failed", {
        error: error instanceof Error ? error.message : String(error),
      });

      // An abort is not a provider failure: wrapping it here would restore
      // the fabricated 500 the client guard just avoided.
      if (isAbortError(error)) {
        throw error;
      }
      throw handleSageMakerError(error, this.modelConfig.endpointName);
    }
  }

  /**
   * Get model configuration summary for debugging
   */
  public getModelInfo() {
    return {
      modelId: this.modelId,
      provider: this.provider,
      specificationVersion: this.specificationVersion,
      endpointName: this.modelConfig.endpointName,
      modelType: this.modelConfig.modelType,
      region: this.config.region,
    };
  }

  /**
   * Test basic connectivity to the SageMaker endpoint
   */
  async testConnectivity(): Promise<ConnectivityResult> {
    try {
      // Use the same pattern as Ollama - pass messages directly
      const result = await this.doGenerate({
        inputFormat: "messages" as const,
        mode: { type: "regular" as const },
        prompt: [
          { role: "user" as const, content: [{ type: "text", text: "Hello" }] },
        ],
        maxTokens: 10,
      });

      return {
        success: !!result.text,
      };
    } catch (error) {
      return {
        success: false,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  /**
   * Batch inference support (Phase 4)
   * Process multiple prompts in a single request for efficiency
   */
  async doBatchGenerate(
    prompts: string[],
    options?: {
      maxTokens?: number;
      temperature?: number;
      topP?: number;
    },
  ): Promise<
    Array<{
      text: string;
      usage: {
        promptTokens: number;
        completionTokens: number;
        total: number;
      };
      finishReason:
        | "stop"
        | "length"
        | "content-filter"
        | "tool-calls"
        | "error"
        | "unknown";
    }>
  > {
    try {
      logger.debug("SageMaker batch generate called", {
        batchSize: prompts.length,
        endpointName: this.modelConfig.endpointName,
      });

      // Advanced parallel processing with dynamic concurrency and error handling
      const results = await this.processPromptsInParallel(prompts, options);

      logger.debug("SageMaker batch generate completed", {
        batchSize: prompts.length,
        successCount: results.length,
      });

      return results;
    } catch (error) {
      logger.error("SageMaker batch generate failed", {
        error: error instanceof Error ? error.message : String(error),
        batchSize: prompts.length,
      });

      // An abort is not a provider failure: wrapping it here would restore
      // the fabricated 500 the client guard just avoided.
      if (isAbortError(error)) {
        throw error;
      }
      throw handleSageMakerError(error, this.modelConfig.endpointName);
    }
  }

  /**
   * Process prompts in parallel with advanced concurrency control and error handling
   */
  private async processPromptsInParallel(
    prompts: string[],
    options?: {
      maxTokens?: number;
      temperature?: number;
      topP?: number;
    },
  ): Promise<
    Array<{
      text: string;
      usage: {
        promptTokens: number;
        completionTokens: number;
        total: number;
      };
      finishReason:
        | "stop"
        | "length"
        | "content-filter"
        | "tool-calls"
        | "error"
        | "unknown";
    }>
  > {
    // Dynamic concurrency based on batch size and endpoint capacity
    const INITIAL_CONCURRENCY = Math.min(
      this.modelConfig.initialConcurrency ?? DEFAULT_INITIAL_CONCURRENCY,
      prompts.length,
    );
    const MAX_CONCURRENCY =
      this.modelConfig.maxConcurrency ?? DEFAULT_MAX_CONCURRENCY;
    const MIN_CONCURRENCY =
      this.modelConfig.minConcurrency ?? DEFAULT_MIN_CONCURRENCY;

    const results: Array<{
      text: string;
      usage: {
        promptTokens: number;
        completionTokens: number;
        total: number;
      };
      finishReason:
        | "stop"
        | "length"
        | "content-filter"
        | "tool-calls"
        | "error"
        | "unknown";
      index: number;
    }> = new Array(prompts.length);

    const errors: Array<{ index: number; error: Error }> = [];

    // Use adaptive semaphore utility for concurrency control
    const semaphore = createAdaptiveSemaphore(
      INITIAL_CONCURRENCY,
      MAX_CONCURRENCY,
      MIN_CONCURRENCY,
    );

    // Process each prompt with adaptive concurrency
    const processPrompt = async (
      prompt: string,
      index: number,
    ): Promise<void> => {
      await semaphore.acquire();

      const startTime = Date.now();
      try {
        const result = await this.doGenerate({
          inputFormat: "messages" as const,
          mode: { type: "regular" as const },
          prompt: [
            {
              role: "user" as const,
              content: [{ type: "text", text: prompt }],
            },
          ],
          maxTokens: options?.maxTokens,
          temperature: options?.temperature,
          topP: options?.topP,
        });

        const duration = Date.now() - startTime;

        results[index] = {
          text: result.text || "",
          usage: {
            promptTokens: result.usage.inputTokens ?? 0,
            completionTokens: result.usage.outputTokens ?? 0,
            total:
              result.usage.totalTokens ??
              (result.usage.inputTokens ?? 0) +
                (result.usage.outputTokens ?? 0),
          },
          finishReason: result.finishReason,
          index,
        };

        // Record successful completion for adaptive concurrency adjustment
        semaphore.recordSuccess(duration);
      } catch (error) {
        errors.push({
          index,
          error: error instanceof Error ? error : new Error(String(error)),
        });

        // Record error for adaptive concurrency adjustment
        const duration = Date.now() - startTime;
        semaphore.recordError(duration);

        // Create error result
        results[index] = {
          text: "",
          usage: { promptTokens: 0, completionTokens: 0, total: 0 },
          finishReason: "error",
          index,
        };
      } finally {
        semaphore.release();
      }
    };

    // Start all requests with concurrency control
    const allPromises = prompts.map((prompt, index) =>
      processPrompt(prompt, index),
    );

    // Wait for all requests to complete
    await Promise.all(allPromises);

    // Log final statistics using semaphore metrics
    const metrics = semaphore.getMetrics();
    logger.debug("Parallel batch processing completed", {
      totalPrompts: prompts.length,
      successCount: metrics.completedCount,
      errorCount: metrics.errorCount,
      finalConcurrency: metrics.currentConcurrency,
      errorRate: metrics.errorCount / prompts.length,
      averageResponseTime: metrics.averageResponseTime,
    });

    // If we have too many errors, log them for debugging
    if (errors.length > 0) {
      logger.warn("Batch processing encountered errors", {
        errorCount: errors.length,
        sampleErrors: errors.slice(0, 3).map((e) => ({
          index: e.index,
          message: e.error.message,
        })),
      });
    }

    // Return results in original order (already sorted by index)
    return results.map(({ text, usage, finishReason }) => ({
      text,
      usage,
      finishReason,
    }));
  }

  /**
   * Enhanced model information with batch capabilities
   */
  public getModelCapabilities() {
    return {
      ...this.getModelInfo(),
      capabilities: {
        streaming: true,
        toolCalling: true,
        structuredOutput: true,
        batchInference: true,
        supportedResponseFormats: ["text", "json_object", "json_schema"],
        supportedToolTypes: ["function"],
        maxBatchSize: 100, // Increased limit with parallel processing
        adaptiveConcurrency: true,
        errorRecovery: true,
      },
    };
  }
}

export default SageMakerLanguageModel;
