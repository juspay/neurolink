import { APIVersions } from "../../../../constants/enums.js";
import type {
  CatalogChatProfile,
  NeurolinkCredentials,
  OpenAICompatChatRequest,
} from "../../../../types/index.js";
import {
  createAzureEndpointConfig,
  validateApiKey,
} from "../../../../utils/providerConfig.js";
import { requiresMaxCompletionTokens } from "../../../openaiChatCompletionsClient.js";
import {
  getOutputBudgetFields,
  moveToCompletionBudgetField,
} from "../../../rules/requestFields.js";

/** Resolve once per provider. The registry may already have supplied a model. */
export function azureEndpoint(
  profile: CatalogChatProfile,
  modelName?: string,
  credentials?: NeurolinkCredentials["azure"],
) {
  const endpoint = process.env.AZURE_OPENAI_ENDPOINT || "";
  let endpointUrl: URL | undefined;
  if (endpoint) {
    try {
      endpointUrl = new URL(
        endpoint.includes("://") ? endpoint : `https://${endpoint}`,
      );
    } catch {
      endpointUrl = undefined;
    }
  }

  const endpointHost = endpointUrl?.hostname ?? "";
  const endpointPath =
    endpointUrl?.pathname && endpointUrl.pathname !== "/"
      ? endpointUrl.pathname.replace(/\/+$/, "")
      : "";
  const isClassicAzureHost = /\.(openai|cognitiveservices)\.azure\.com$/.test(
    endpointHost,
  );

  // Classic Azure owns the whole path. Foundry may sit behind a gateway.
  let deploymentPathPrefix: string;
  if (isClassicAzureHost) {
    deploymentPathPrefix = "/openai";
  } else {
    const hasOpenAIPathSuffix = /\/openai(?:\/v\d+)?$/.test(endpointPath);
    deploymentPathPrefix = hasOpenAIPathSuffix
      ? endpointPath
      : `${endpointPath}/openai`;
  }

  const resourceOrigin = endpointUrl?.origin ?? "";
  const deployment =
    credentials?.deploymentName ||
    modelName ||
    (profile.models.env && process.env[profile.models.env]) ||
    process.env.AZURE_OPENAI_DEPLOYMENT ||
    process.env.AZURE_OPENAI_DEPLOYMENT_ID ||
    profile.models.default;
  const apiVersion =
    credentials?.apiVersion ||
    process.env.AZURE_API_VERSION ||
    APIVersions.AZURE_LATEST;
  const envMaxCompletion = process.env.AZURE_OPENAI_USE_MAX_COMPLETION_TOKENS;
  const useMaxCompletionTokensOverride =
    credentials?.useMaxCompletionTokens ??
    (envMaxCompletion === undefined
      ? undefined
      : /^(1|true|yes)$/i.test(envMaxCompletion));

  if (!endpoint) {
    validateApiKey(createAzureEndpointConfig());
  } else if (
    !endpointUrl ||
    !["http:", "https:"].includes(endpointUrl.protocol)
  ) {
    throw new Error(
      "AZURE_OPENAI_ENDPOINT must specify a valid HTTP or HTTPS endpoint",
    );
  }
  if (!deployment) {
    throw new Error("Azure chat profile requires a default deployment");
  }

  return {
    baseURL: resourceOrigin,
    deployment,
    apiVersion,
    deploymentPathPrefix,
    useMaxCompletionTokensOverride,
    getChatCompletionsURL(modelId: string): string {
      const selected = modelId || deployment;
      const prefix = deploymentPathPrefix.replace(/\/+$/, "");
      return (
        `${resourceOrigin}${prefix}/deployments/${selected}` +
        `/chat/completions?api-version=${apiVersion}`
      );
    },
    adjustRequestBody(
      body: OpenAICompatChatRequest,
      modelId: string,
    ): OpenAICompatChatRequest {
      const needsMaxCompletion =
        useMaxCompletionTokensOverride ?? requiresMaxCompletionTokens(modelId);
      const { maxTokens } = getOutputBudgetFields(profile.rules.request);
      const fields: Record<string, unknown> = body;
      if (fields[maxTokens] !== undefined && needsMaxCompletion) {
        return moveToCompletionBudgetField(profile.rules.request, body);
      }
      return body;
    },
  };
}
