/**
 * Streaming response handling for Amazon SageMaker Provider (Phase 2)
 *
 * A streamed reply is read to its end, in whatever format the endpoint sent it,
 * and then passed on in chunks.
 */

import { ReadableStream } from "stream/web";
import type {
  SageMakerStreamChunk,
  SageMakerUsage,
  SageMakerConfig,
  SageMakerReadReply,
  UnknownRecord,
} from "../../types/index.js";
import { handleSageMakerError, SageMakerError } from "./errors.js";
import { logger } from "../../utils/logger.js";
import { estimateTokens } from "../../utils/tokenEstimation.js";
import { getUsageDialect, readUsageCounts } from "../rules/wireUsage.js";
import {
  getFinishReasonMap,
  translateFinishReason,
} from "../rules/finishReasons.js";

const BODY_USAGE = getUsageDialect("sagemaker", "responseBody");
const HF_BODY_USAGE = getUsageDialect("sagemaker", "huggingface");

const HF_FINISH = getFinishReasonMap("sagemaker", "huggingfaceStream");
const OPENAI_FINISH = getFinishReasonMap("sagemaker", "openaiStream");
const ENDPOINT_FINISH = getFinishReasonMap("sagemaker", "endpoint");

/** The first line of a reply in server-sent events. */
const EVENT_STREAM_START = /^\s*(?::|(?:data|event|id|retry):)/;

/**
 * Synthetic streaming delay in milliseconds for simulating real-time response
 */
const SYNTHETIC_STREAMING_DELAY_MS = 50;

/**
 * Create a stream from the reply of a SageMaker endpoint
 *
 * @param responseStream - Raw response stream from SageMaker endpoint
 * @param endpointName - SageMaker endpoint name, for the log
 * @param config - SageMaker configuration
 * @param options - Stream options and metadata
 * @returns Promise resolving to ReadableStream compatible with AI SDK
 */
export async function createSageMakerStream(
  responseStream: AsyncIterable<Uint8Array>,
  endpointName: string,
  config: SageMakerConfig,
  options: {
    prompt?: string;
    abortSignal?: AbortSignal;
    onChunk?: (chunk: SageMakerStreamChunk) => void;
    onComplete?: (usage: SageMakerUsage) => void;
    onError?: (error: Error) => void;
  } = {},
): Promise<ReadableStream<unknown>> {
  logger.debug("Reading streamed reply", { endpointName });
  return createSyntheticStreamFromResponse(responseStream, options);
}

/**
 * The text of a complete reply and how it ended. Its format is told from the
 * reply itself: server-sent events, one JSON body, or JSON lines.
 */
function readReply(reply: string): SageMakerReadReply {
  let bodies: unknown[];
  let done = false;
  if (EVENT_STREAM_START.test(reply)) {
    bodies = reply
      .replace(/\r\n?/g, "\n")
      .split("\n\n")
      .flatMap((event) => {
        const lines = event
          .split("\n")
          .filter((line) => line.startsWith("data:"))
          .map((line) => line.slice(5).trim())
          .filter((line) => {
            done ||= line === "[DONE]";
            return line && line !== "[DONE]";
          });
        if (lines.length < 2) {
          return lines;
        }
        // One body over several lines, or events without an empty line between.
        try {
          JSON.parse(lines.join("\n"));
          return [lines.join("\n")];
        } catch {
          return lines;
        }
      })
      .map((data) => JSON.parse(data) as unknown);
  } else {
    try {
      bodies = [JSON.parse(reply)];
    } catch (error) {
      const lines = reply.split("\n").filter((line) => line.trim());
      if (lines.length < 2) {
        throw error;
      }
      bodies = lines.map((line) => JSON.parse(line) as unknown);
    }
  }

  let text: string | undefined;
  let tokens: string | undefined;
  let partial = bodies.length > 1;
  const ended: Omit<SageMakerReadReply, "text"> = {};
  for (const body of bodies) {
    const part = readBody(body);
    text = part.text === undefined ? text : (text ?? "") + part.text;
    partial ||= part.partial === true;
    tokens = part.token === undefined ? tokens : (tokens ?? "") + part.token;
    ended.finishReason = part.finishReason ?? ended.finishReason;
    ended.generatedTokens = part.generatedTokens ?? ended.generatedTokens;
    if (part.usage) {
      // Input and output can be reported apart.
      const promptTokens = part.usage.promptTokens || ended.usage?.promptTokens;
      const completionTokens =
        part.usage.completionTokens || ended.usage?.completionTokens;
      const sum = (promptTokens ?? 0) + (completionTokens ?? 0);
      ended.usage = {
        promptTokens: promptTokens ?? 0,
        completionTokens: completionTokens ?? 0,
        total: Math.max(part.usage.total ?? 0, sum),
      };
    }
  }
  // One whole body, [DONE] or the whole text after the tokens marks the end.
  if (partial && !done && (tokens === undefined || text === undefined)) {
    ended.finishReason ??= "unknown";
  }
  // The last event of Hugging Face has the whole text again, at times with
  // the prompt before it.
  const known = tokens || (text ?? tokens);
  if (known !== undefined) {
    return { text: known, ...ended };
  }
  if (bodies.length !== 1) {
    throw new SageMakerError(
      "SageMaker streaming error: the reply has no text in a known format",
      { code: "MODEL_ERROR", statusCode: 500, retryable: false },
    );
  }
  const fallback: unknown = extractTextFromResponse(bodies[0] as UnknownRecord);
  return {
    text: typeof fallback === "string" ? fallback : JSON.stringify(fallback),
    ...ended,
  };
}

/** What one JSON body, event or line of a reply holds. */
function readBody(value: unknown): Omit<SageMakerReadReply, "text"> & {
  text?: string;
  token?: string;
  /** A piece of an answer: a token or a delta. */
  partial?: boolean;
} {
  const first = Array.isArray(value) ? (value[0] as unknown) : value;
  if (typeof first === "string") {
    return { text: first };
  }
  if (!first || typeof first !== "object") {
    return {};
  }
  const body = first as UnknownRecord;
  const details = body.details as
    | { finish_reason?: unknown; generated_tokens?: unknown }
    | null
    | undefined;
  const choice = Array.isArray(body.choices)
    ? (body.choices as UnknownRecord[]).find((c) => (c.index ?? 0) === 0)
    : undefined;
  const [table, reason] =
    typeof details?.finish_reason === "string"
      ? [HF_FINISH, details.finish_reason]
      : choice
        ? [OPENAI_FINISH, choice.finish_reason]
        : [ENDPOINT_FINISH, body.finish_reason];
  // A failure after the first token can be reported by this reason alone.
  if (body.error || reason === "error") {
    const { message } = (body.error ?? {}) as { message?: unknown };
    throw new SageMakerError(
      `SageMaker streaming error: ${String(message ?? body.error ?? "the model stopped with an error")}`,
      { code: "MODEL_ERROR", statusCode: 500, retryable: false },
    );
  }
  const delta = choice?.delta as { content?: unknown } | undefined;
  const message = choice?.message as { content?: unknown } | undefined;
  const token = body.token as
    | { text?: unknown; special?: unknown; special_token?: unknown }
    | null
    | undefined;
  const texts = [
    delta?.content,
    message?.content,
    choice?.text,
    body.generated_text,
    body.generation,
    Array.isArray(body.outputs) ? body.outputs[0] : body.outputs,
    body.text,
    body.output,
    body.response,
    body.content,
  ].filter((text) => typeof text === "string");
  return {
    partial: Boolean(token || delta),
    // A choice without text, such as the last event or a filtered one, adds none.
    text: texts.find(Boolean) ?? texts[0] ?? (choice ? "" : undefined),
    // A special token, such as the end mark, counts as a token without text.
    token:
      typeof token?.text !== "string"
        ? undefined
        : token.special === true || token.special_token === true
          ? ""
          : token.text,
    finishReason:
      typeof reason === "string"
        ? (translateFinishReason(table, reason) ?? undefined)
        : undefined,
    generatedTokens:
      typeof details?.generated_tokens === "number"
        ? details.generated_tokens
        : undefined,
    usage: parseUsageFromResponseBody(body),
  };
}

/**
 * Extract generated text from SageMaker response
 */
export function extractTextFromResponse(responseBody: UnknownRecord): string {
  // Handle common SageMaker response formats
  if (typeof responseBody === "string") {
    return responseBody;
  }

  if (responseBody.generated_text) {
    return responseBody.generated_text as string;
  }

  if (responseBody.outputs) {
    return responseBody.outputs as string;
  }

  if (responseBody.text) {
    return responseBody.text as string;
  }

  if (Array.isArray(responseBody) && responseBody[0]?.generated_text) {
    return responseBody[0].generated_text;
  }

  // Handle response with tool calls
  if (responseBody.choices && Array.isArray(responseBody.choices)) {
    const choice = responseBody.choices[0];
    if (typeof choice?.message?.content === "string") {
      return choice.message.content;
    }
    // A tool-only assistant turn has no text. Serializing the entire
    // endpoint response here would replay its envelope as assistant prose.
    if (choice?.message?.tool_calls?.length) {
      return "";
    }
  }

  // Fallback: stringify the entire response
  return JSON.stringify(responseBody);
}

/**
 * Create a synthetic stream from complete response (fallback)
 */
async function createSyntheticStreamFromResponse(
  responseStream: AsyncIterable<Uint8Array>,
  options: {
    prompt?: string;
    onChunk?: (chunk: SageMakerStreamChunk) => void;
    onComplete?: (usage: SageMakerUsage) => void;
    onError?: (error: Error) => void;
  },
): Promise<ReadableStream<unknown>> {
  return new ReadableStream({
    async start(controller) {
      try {
        // Collect complete response
        const chunks: Uint8Array[] = [];
        const reader = responseStream[Symbol.asyncIterator]();

        while (true) {
          const { done, value } = await reader.next();
          if (done) {
            break;
          }
          chunks.push(value);
        }

        // Optimized concatenation: calculate total size first to avoid intermediate arrays
        // This prevents memory allocation overhead for large responses
        let totalSize = 0;
        for (const chunk of chunks) {
          totalSize += chunk.length;
        }

        // Pre-allocate buffer with exact size to avoid reallocations
        const completeData = new Uint8Array(totalSize);
        let offset = 0;

        // Direct memory copy without intermediate buffer creation
        for (const chunk of chunks) {
          completeData.set(chunk, offset);
          offset += chunk.length;
        }

        const responseText = new TextDecoder().decode(completeData);
        const { text, finishReason, usage, generatedTokens } =
          readReply(responseText);

        // Create synthetic streaming by chunking the text, white space kept
        const words = text.match(/\s*\S+|\s+$/g) ?? [];
        const chunkSize = Math.max(1, Math.floor(words.length / 10)); // ~10 chunks

        for (let i = 0; i < words.length; i += chunkSize) {
          const deltaChunk = words.slice(i, i + chunkSize).join("");

          const streamPart = {
            type: "text-delta" as const,
            textDelta: deltaChunk,
          };

          controller.enqueue(streamPart);
          options.onChunk?.({
            content: deltaChunk,
            done: false,
          });

          // Add small delay to simulate streaming
          await new Promise((resolve) =>
            setTimeout(resolve, SYNTHETIC_STREAMING_DELAY_MS),
          );
        }

        // Final chunk with usage
        const estimate = estimateTokenUsage(options.prompt || "", text);
        const completionTokens = generatedTokens ?? estimate.completionTokens;
        const reported = usage ?? {
          promptTokens: estimate.promptTokens,
          completionTokens,
          total: estimate.promptTokens + completionTokens,
        };
        const finalChunk = {
          type: "finish" as const,
          finishReason: finishReason ?? "stop",
          usage: toLanguageModelV2Usage(reported),
        };

        controller.enqueue(finalChunk);
        options.onComplete?.(reported);
        controller.close();
      } catch (error) {
        const sagemakerError = handleSageMakerError(error);
        options.onError?.(sagemakerError);
        controller.error(sagemakerError);
      }
    },
  });
}

/**
 * Create a synthetic stream from complete text (for backward compatibility)
 */
export async function createSyntheticStream(
  text: string,
  usage: SageMakerUsage,
  options: {
    onChunk?: (chunk: SageMakerStreamChunk) => void;
    onComplete?: (usage: SageMakerUsage) => void;
  } = {},
): Promise<ReadableStream<unknown>> {
  return new ReadableStream({
    start(controller) {
      // Send the complete text as a single delta
      const streamPart = {
        type: "text-delta" as const,
        textDelta: text,
      };

      controller.enqueue(streamPart);
      options.onChunk?.({
        content: text,
        done: false,
      });

      // Send completion
      const finalChunk = {
        type: "finish" as const,
        finishReason: "stop" as const,
        usage: toLanguageModelV2Usage(usage),
      };

      controller.enqueue(finalChunk);
      options.onComplete?.(usage);
      controller.close();
    },
  });
}

/**
 * Map the internal SageMakerUsage shape to AI SDK v2 usage keys. Stream
 * finish parts previously carried promptTokens/completionTokens, but the
 * SDK's v2→v3 bridge reads inputTokens/outputTokens/totalTokens — every
 * streamed SageMaker turn resolved to undefined (zero) usage.
 */
function toLanguageModelV2Usage(usage: SageMakerUsage | undefined): {
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
} {
  const inputTokens = usage?.promptTokens ?? 0;
  const outputTokens = usage?.completionTokens ?? 0;
  return {
    inputTokens,
    outputTokens,
    totalTokens: usage?.total || inputTokens + outputTokens,
  };
}

/**
 * Extract REAL token usage from a complete (non-streaming) SageMaker
 * response body when the endpoint reports it. Covers the OpenAI-compatible
 * shape (vLLM / TGI-OpenAI: usage.prompt_tokens/completion_tokens), the
 * generic input_tokens/output_tokens shape, and the HuggingFace TGI shape
 * (details.tokens.input/generated). Returns undefined when no real counts
 * are present so callers can fall back to estimateTokenUsage.
 */
export function parseUsageFromResponseBody(
  body: Record<string, unknown> | Array<Record<string, unknown>>,
): SageMakerUsage | undefined {
  // TGI-style endpoints wrap the response in an array
  // ([{ generated_text, details: { tokens } }]) — normalize to the first
  // item so those endpoints get real usage instead of the char estimate.
  const responseBody = Array.isArray(body) ? body[0] : body;
  if (!responseBody || typeof responseBody !== "object") {
    return undefined;
  }
  const usageRecord = (responseBody.usage ?? responseBody.tokens) as
    | Record<string, unknown>
    | undefined;
  if (usageRecord && typeof usageRecord === "object") {
    const counts = readUsageCounts(BODY_USAGE, usageRecord);
    if (counts.promptTokens > 0 || counts.completionTokens > 0) {
      return counts;
    }
  }
  const details = responseBody.details as Record<string, unknown> | undefined;
  const tokens = details?.tokens as Record<string, unknown> | undefined;
  if (tokens && typeof tokens === "object") {
    const counts = readUsageCounts(HF_BODY_USAGE, tokens);
    if (counts.promptTokens > 0 || counts.completionTokens > 0) {
      return counts;
    }
  }
  return undefined;
}

/**
 * Estimate token usage from text content
 *
 * @param prompt - Input prompt text
 * @param completion - Generated completion text
 * @returns Estimated usage information
 */
export function estimateTokenUsage(
  prompt: string,
  completion: string,
): SageMakerUsage {
  const promptTokens = estimateTokens(prompt, "sagemaker");
  const completionTokens = estimateTokens(completion, "sagemaker");

  return {
    promptTokens,
    completionTokens,
    total: promptTokens + completionTokens,
  };
}
