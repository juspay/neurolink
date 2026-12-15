import { modelConfig } from "../../../core/modelConfiguration.js";
import type {
  OpenAICompatBuildBodyArgs,
  OpenAICompatChatRequest,
} from "../../../types/index.js";
import { isGemini25Model } from "../../../utils/modelDetection.js";
import { parseTimeout } from "../../../utils/timeout.js";
import { requiresMaxCompletionTokens } from "../../openaiChatCompletionsClient.js";
import {
  getOutputBudgetFields,
  moveToCompletionBudgetField,
} from "../../rules/requestFields.js";
import { getToolSupportFallback } from "../../rules/topicRules.js";
import type { resolveProfile } from "./resolveProfile.js";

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
  const budget = chat.profile.request?.completionBudget;
  if (!budget) {
    return body;
  }
  const wire = chat.profile.rules.request;
  const useCompletion =
    budget === "deployment-override"
      ? (chat.endpoint?.useMaxCompletionTokens ??
        requiresMaxCompletionTokens(modelId))
      : requiresMaxCompletionTokens(modelId);
  if (!useCompletion) {
    return body;
  }
  if (budget === "deployment-override") {
    const fields: Record<string, unknown> = body;
    if (fields[getOutputBudgetFields(wire).maxTokens] === undefined) {
      return body;
    }
  }
  return moveToCompletionBudgetField(wire, body);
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
    const model = modelName || chat.defaultModel();
    return (
      chat.capabilities?.supportsTools(model) ??
      getToolSupportFallback(chat.profile.id).some((pattern) =>
        model.toLowerCase().includes(pattern.toLowerCase()),
      )
    );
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
