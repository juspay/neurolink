import { modelConfig } from "../../../core/modelConfiguration.js";
import type {
  OpenAICompatBuildBodyArgs,
  OpenAICompatChatRequest,
} from "../../../types/index.js";
import { logger } from "../../../utils/logger.js";
import { isGemini25Model } from "../../../utils/modelDetection.js";
import { parseTimeout } from "../../../utils/timeout.js";
import { requiresMaxCompletionTokens } from "../../openaiChatCompletionsClient.js";
import { inModelFamily } from "../../rules/modelFamilies.js";
import {
  moveToCompletionBudgetField,
  toWireParams,
} from "../../rules/requestFields.js";
import type { resolveProfile } from "./resolveProfile.js";

/** Models already warned about: a tool loop repeats the request. */
const warnedReasoningOff = new Set<string>();

export function profileBodyOptions(
  chat: ReturnType<typeof resolveProfile>,
  modelId: string,
  options: OpenAICompatBuildBodyArgs["options"],
): OpenAICompatBuildBodyArgs["options"] {
  const request = chat.profile.request;
  if (
    request?.omitMaxTokensFor === "gemini25" &&
    options.maxTokens !== undefined &&
    isGemini25Model(modelId.slice(modelId.lastIndexOf("/") + 1))
  ) {
    options = { ...options, maxTokens: undefined };
  }
  return chat.extraBody?.(modelId, options) ?? options;
}

export function profileRequestBody(
  chat: ReturnType<typeof resolveProfile>,
  body: OpenAICompatChatRequest,
  modelId: string,
): OpenAICompatChatRequest {
  // Some reasoning models take function tools on Chat Completions only with
  // reasoning off. A request without tools keeps the model's default.
  if (
    chat.profile.request?.reasoningOffForTools &&
    body.tools?.length &&
    inModelFamily("chatToolsNeedReasoningOff", modelId.replace(/^.*\//, ""))
  ) {
    const target = `${chat.profile.id}/${modelId}`;
    if (!warnedReasoningOff.has(target)) {
      warnedReasoningOff.add(target);
      logger.warn(
        `${target}: reasoning is off for this request because it carries tools`,
      );
    }
    body = {
      ...body,
      ...toWireParams(chat.profile.rules.request, { reasoningEffort: "none" }),
    };
  }
  const budget = chat.profile.request?.completionBudget;
  if (!budget) {
    return body;
  }
  const wire = chat.profile.rules.request;
  if (budget === "deployment-override") {
    return chat.endpoint?.adjustRequestBody(body, modelId) ?? body;
  }
  return requiresMaxCompletionTokens(modelId)
    ? moveToCompletionBudgetField(wire, body)
    : body;
}

/**
 * The /responses address for a request that must use it: a model that takes
 * function tools only there, a request that carries tools, and OpenAI's own
 * host. A gateway behind the same provider may not serve that path.
 */
export function profileResponsesURL(
  chat: ReturnType<typeof resolveProfile>,
  body: OpenAICompatChatRequest,
  modelId: string,
): string | undefined {
  if (
    !chat.profile.request?.responsesApiForTools ||
    !body.tools?.length ||
    !inModelFamily("responsesApiForTools", modelId.replace(/^.*\//, ""))
  ) {
    return undefined;
  }
  const url = new URL(chat.config.baseURL);
  if (url.hostname !== "api.openai.com") {
    return undefined;
  }
  url.pathname = `${url.pathname.replace(/\/+$/, "")}/responses`;
  return url.toString();
}

export function profileToolSupport(
  chat: ReturnType<typeof resolveProfile>,
  modelName: string,
): boolean | undefined {
  const policy = chat.profile.request?.tools;
  if (policy === "model-config") {
    const config = modelConfig.getProviderConfiguration(chat.profile.id);
    const patterns =
      (config?.modelBehavior?.toolCapableModels as string[]) || [];
    const model = (modelName ?? chat.defaultModel()).toLowerCase();
    return (
      patterns.length === 0 ||
      patterns.some((pattern) => model.includes(pattern.toLowerCase()))
    );
  }
  if (policy === "discovered") {
    return chat.supportsTools?.(modelName || chat.defaultModel());
  }
  return undefined;
}

export function profileTimeout(
  envName: string | undefined,
): number | undefined {
  const value = envName && process.env[envName]?.trim();
  if (value) {
    try {
      const parsed = parseTimeout(value);
      if (
        parsed !== undefined &&
        Number.isFinite(parsed) &&
        parsed > 0 &&
        parsed <= 2_147_483_647
      ) {
        return parsed;
      }
    } catch {
      // An invalid environment override leaves the normal timeout in force.
    }
  }
  return undefined;
}
