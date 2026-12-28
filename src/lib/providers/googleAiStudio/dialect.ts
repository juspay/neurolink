import type {
  GeminiStepRequest,
  GeminiTurnContent,
  GenAIClient,
  LanguageModelV3CallOptions,
  ModelMessage,
  StreamOptions,
  TextGenerationOptions,
  ZodUnknownSchema,
} from "../../types/index.js";
import { isToolsSchemaExclusionInForce } from "../../core/modules/structuredOutputPolicy.js";
import { toNativeToolDeclarations } from "../../core/nativeToolFormat.js";
import { logger } from "../../utils/logger.js";
import {
  buildGeminiResponseSchema,
  buildNativeConfig,
  buildUserPartsWithMultimodal,
  appendUserTurn,
  prependConversationMessages,
  geminiContentsToV3Prompt,
  v3PromptToGeminiContents,
} from "../googleNativeGemini3/index.js";
import {
  nativeTransportMode,
  resolveNativeDialect,
} from "../rules/nativeDialect.js";

/**
 * Seed the V3 prompt caller model middleware sees with the turn's current
 * system instruction. Gemini has no wire-visible system role — the
 * instruction rides separately on `config.systemInstruction` — so
 * `geminiContentsToV3Prompt(contents)` alone can never emit a system
 * message, and `transformParams` never sees the caller's real system
 * prompt to inspect, edit or remove. Prepending it here as a leading
 * `{role: "system"}` V3 message makes it visible; `v3PromptToGeminiContents`
 * reads it straight back out as `systemText` on the way back in.
 */
function buildMiddlewareVisiblePrompt(
  config: Record<string, unknown>,
  contents: GeminiTurnContent[],
): ModelMessage[] {
  const systemInstruction = config.systemInstruction;
  const leadingSystemMessage: ModelMessage[] =
    typeof systemInstruction === "string" && systemInstruction.length > 0
      ? [{ role: "system", content: systemInstruction }]
      : [];
  return [...leadingSystemMessage, ...geminiContentsToV3Prompt(contents)];
}

/** Apply the same exclusion after each host has resolved its own tools. */
export function withoutConflictingTools<
  T extends StreamOptions | TextGenerationOptions,
>(provider: string, model: string, options: T): T {
  const wantsJson = options.output?.format === "json" || options.schema;
  const exclusion = isToolsSchemaExclusionInForce(
    provider,
    model,
    !options.disableTools,
    Object.keys(options.tools ?? {}).length,
  );
  if (wantsJson && exclusion) {
    logger.warn(
      "[GoogleAIStudio] Gemini does not support tools and JSON schema output simultaneously. Disabling tools for this request.",
    );
    return { ...options, disableTools: true, tools: {} };
  }
  return options;
}

/** Both operations use the streaming transport, including buffered generate. */
export async function createAiStudioDialect(
  provider: string,
  modelName: string,
  operation: "generate" | "stream",
  options: TextGenerationOptions | StreamOptions,
  promptText: string | undefined,
  client: GenAIClient,
) {
  const route = resolveNativeDialect(provider, modelName);
  if (
    route?.wire !== "gemini" ||
    route.transportHook !== "google-ai.generateContent" ||
    route.historyHook !== "google-ai.geminiHistory" ||
    route.system !== "systemInstruction" ||
    nativeTransportMode(route, operation) !== "stream"
  ) {
    throw new Error("Invalid Google AI Studio Gemini dialect configuration");
  }
  const currentContents: GeminiTurnContent[] = [];
  prependConversationMessages(currentContents, options.conversationMessages);
  const parts = await buildUserPartsWithMultimodal(
    options.input,
    promptText,
    `[GoogleAIStudio:${operation}]`,
    modelName,
  );
  appendUserTurn(currentContents, parts);
  const declarationsResult =
    options.tools &&
    Object.keys(options.tools).length > 0 &&
    !options.disableTools
      ? toNativeToolDeclarations(options.tools, "functionDeclarations")
      : undefined;
  const toolsConfig = declarationsResult?.toolsConfig;
  if (toolsConfig) {
    logger.debug(
      operation === "stream"
        ? "[GoogleAIStudio] Converted tools for native SDK"
        : "[GoogleAIStudio] Converted tools for native SDK generate",
      {
        toolCount: toolsConfig[0].functionDeclarations.length,
        toolNames: toolsConfig[0].functionDeclarations.map((t) => t.name),
      },
    );
  }
  const wantsNativeJson =
    !toolsConfig && (options.output?.format === "json" || !!options.schema);
  const nativeResponseSchema =
    wantsNativeJson && options.schema
      ? buildGeminiResponseSchema(options.schema as ZodUnknownSchema)
      : undefined;

  const config = buildNativeConfig(
    {
      ...options,
      // Effective model (falls back to the instance default) so the
      // registry sampling-support check sees the model actually used.
      model: modelName,
      wantsJsonOutput: wantsNativeJson,
      responseSchema: nativeResponseSchema,
    },
    toolsConfig,
  );

  return {
    declarationsResult,
    // Seed middleware from the filtered sampling values, never raw options.
    middlewareParams(composedSignal: AbortSignal): LanguageModelV3CallOptions {
      return {
        prompt: buildMiddlewareVisiblePrompt(config, currentContents),
        ...(typeof config.maxOutputTokens === "number"
          ? { maxOutputTokens: config.maxOutputTokens }
          : {}),
        ...(typeof config.temperature === "number"
          ? { temperature: config.temperature }
          : {}),
        ...(typeof config.topP === "number" ? { topP: config.topP } : {}),
        abortSignal: composedSignal,
      };
    },
    fromMiddleware(params: LanguageModelV3CallOptions) {
      const { contents: transformedContents, systemText } =
        v3PromptToGeminiContents(params.prompt);
      const effectiveConfig: Record<string, unknown> = {
        ...config,
        ...(typeof params.temperature === "number"
          ? { temperature: params.temperature }
          : {}),
        ...(typeof params.maxOutputTokens === "number"
          ? { maxOutputTokens: params.maxOutputTokens }
          : {}),
        ...(typeof params.topP === "number" ? { topP: params.topP } : {}),
      };
      // Unconditional, not `...(systemText ? {...} : {})`: the
      // leading system message `buildMiddlewareVisiblePrompt` seeds
      // above means an ABSENT `systemText` is itself middleware's
      // answer — it stripped the caller's system prompt — not
      // "nothing to override". A conditional spread here would fall
      // through to `config`'s own `systemInstruction` and silently
      // undo that removal.
      if (systemText) {
        effectiveConfig.systemInstruction = systemText;
      } else {
        delete effectiveConfig.systemInstruction;
      }

      return { contents: transformedContents, config: effectiveConfig };
    },
    buildRequest(
      contents: GeminiTurnContent[],
      config: Record<string, unknown>,
    ): GeminiStepRequest {
      return { model: modelName, contents, config };
    },
    sendStep(request: unknown, signal: AbortSignal) {
      const built = request as GeminiStepRequest;
      // The SDK reads cancellation only from config.abortSignal.
      return client.models.generateContentStream({
        ...built,
        config: { ...(built.config ?? {}), abortSignal: signal },
      });
    },
  };
}
