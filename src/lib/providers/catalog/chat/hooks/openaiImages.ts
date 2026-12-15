import { createProxyFetch } from "../../../../proxy/proxyFetch.js";
import type {
  EnhancedGenerateResult,
  OpenAICompatConfig,
  TextGenerationOptions,
} from "../../../../types/index.js";
import { logger } from "../../../../utils/logger.js";
import { safeDownload } from "../../../../utils/safeFetch.js";
import { MAX_IMAGE_BYTES } from "../../../../utils/sizeGuard.js";
import { stripTrailingSlash } from "../../../openaiChatCompletionsClient.js";
import {
  authHeaders,
  getDefaultBaseURL,
  imageCount,
  imageSize,
} from "../../../rules/topicRules.js";

export async function openaiImageGeneration(
  config: Required<Pick<OpenAICompatConfig, "baseURL" | "apiKey">>,
  modelName: string,
  options: TextGenerationOptions,
): Promise<EnhancedGenerateResult> {
  const startTime = Date.now();
  const prompt = options.prompt ?? options.input?.text ?? "";
  if (!prompt.trim()) {
    throw new Error(
      "OpenAI image generation requires a prompt (input.text or prompt)",
    );
  }

  const model = options.model ?? modelName;
  const baseURL = stripTrailingSlash(
    config.baseURL ?? getDefaultBaseURL("openai"),
  );
  const extras = options as TextGenerationOptions & {
    aspectRatio?: string;
    numberOfImages?: number;
    quality?: string;
    style?: string;
    size?: string;
  };
  const size = extras.size ?? imageSize("openai", model, extras.aspectRatio);
  const n = imageCount("openai", model, extras.numberOfImages ?? 1);
  const body: Record<string, unknown> = { model, prompt, n, size };

  // GPT Image rejects response_format. DALL-E 2 rejects quality and style.
  if (model === "gpt-image-1") {
    if (extras.quality) {
      body.quality = extras.quality;
    }
  } else if (model.startsWith("dall-e-3")) {
    body.response_format = "b64_json";
    if (extras.quality) {
      body.quality = extras.quality;
    }
    if (extras.style) {
      body.style = extras.style;
    }
  } else {
    body.response_format = "b64_json";
  }

  const REQUEST_TIMEOUT_MS = 120_000;
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  let data: {
    data?: Array<{
      b64_json?: string;
      url?: string;
      revised_prompt?: string;
    }>;
  };
  try {
    const proxyFetch = createProxyFetch();
    const response = await proxyFetch(`${baseURL}/images/generations`, {
      method: "POST",
      headers: {
        ...authHeaders("openai", config.apiKey),
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    if (!response.ok) {
      const text = await response.text();
      throw new Error(
        `OpenAI image generation failed: ${response.status} — ${text}`,
      );
    }
    data = await response.json();
  } catch (err: unknown) {
    if (err instanceof Error && err.name === "AbortError") {
      throw new Error(
        `OpenAI image generation timed out after ${REQUEST_TIMEOUT_MS / 1000}s`,
        { cause: err },
      );
    }
    throw err;
  } finally {
    clearTimeout(timeoutId);
  }

  const first = data.data?.[0];
  if (!first) {
    throw new Error("OpenAI image generation returned no images");
  }

  let base64 = first.b64_json;
  if (!base64 && first.url) {
    // A URL returned by the service still needs the pinned, capped download.
    const buf = await safeDownload(first.url, {
      maxBytes: MAX_IMAGE_BYTES,
      label: "OpenAI image fallback",
      timeoutMs: 60_000,
    });
    base64 = buf.toString("base64");
  }
  if (!base64) {
    throw new Error(
      "OpenAI image generation returned neither b64_json nor a URL",
    );
  }

  const generationTimeMs = Date.now() - startTime;
  logger.info(
    `[OpenAIProvider] Generated image (${base64.length} base64 chars) in ${generationTimeMs}ms — model ${model}`,
  );
  return {
    content: first.revised_prompt ?? prompt,
    provider: "openai",
    model,
    usage: { input: 0, output: 0, total: 0 },
    imageOutput: { base64 },
  };
}
