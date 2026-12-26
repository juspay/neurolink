import { APIVersions } from "../../../../constants/enums.js";
import type {
  CatalogChatProfile,
  NeurolinkCredentials,
  OpenAICompatChatRequest,
} from "../../../../types/index.js";
import {
  credentialEnv,
  isStrictCredentials,
  keyRequiredWithBaseURLError,
  requireStrictCredential,
} from "../../../../utils/credentialPolicy.js";
import { ErrorFactory } from "../../../../utils/errorHandling.js";
import { logger } from "../../../../utils/logger.js";
import {
  createAzureAPIKeyConfig,
  createAzureEndpointConfig,
  validateApiKey,
} from "../../../../utils/providerConfig.js";
import { requiresMaxCompletionTokens } from "../../../openaiChatCompletionsClient.js";
import {
  getOutputBudgetFields,
  moveToCompletionBudgetField,
} from "../../../rules/requestFields.js";

/** One DNS label: an Azure resource name, never a host or a path. */
const AZURE_RESOURCE_NAME = /^[A-Za-z0-9][A-Za-z0-9-]{0,63}$/;

/** Resolve once per provider. The registry may already have supplied a model. */
export function azureEndpoint(
  profile: CatalogChatProfile,
  modelName?: string,
  credentials?: NeurolinkCredentials["azure"],
) {
  // The key and the endpoint decide whose account is billed and where the
  // key is sent, so under strict credentials neither comes from the
  // environment (credentialEnv returns undefined there).
  const apiKey =
    credentials?.apiKey || credentialEnv("AZURE_OPENAI_API_KEY") || "";
  // Precedence: `credentials.azure.endpoint`, then the classic host derived
  // from `credentials.azure.resourceName` (only with the credentials' own
  // key), then AZURE_OPENAI_ENDPOINT. A caller's key never goes to the
  // host's resource.
  const ownKey = Boolean(credentials?.apiKey?.trim());
  const namedResource = credentials?.resourceName?.trim();
  // A resource name is one DNS label: anything else would replace the host
  // the key is sent to.
  if (namedResource && !AZURE_RESOURCE_NAME.test(namedResource)) {
    throw ErrorFactory.invalidConfiguration(
      "credentials.azure.resourceName",
      "must be an Azure resource name (letters, digits and hyphens, starting with a letter or digit, at most 64 characters)",
    );
  }
  // The credentials' own endpoint takes only the credentials' own key.
  if (credentials?.endpoint?.trim() && !ownKey) {
    throw keyRequiredWithBaseURLError("azure", "credentials.azure.apiKey");
  }
  // Without its own key a resource name is ignored outside strict mode and
  // refused under it, where there is no environment fallback.
  if (namedResource && !ownKey) {
    if (isStrictCredentials()) {
      throw keyRequiredWithBaseURLError("azure", "credentials.azure.apiKey");
    }
    logger.warn(
      "[AzureOpenAI] credentials.azure.resourceName is ignored without credentials.azure.apiKey; using AZURE_OPENAI_ENDPOINT",
    );
  }
  const resourceName = ownKey ? namedResource : undefined;
  const endpoint =
    credentials?.endpoint?.trim() ||
    (resourceName ? `https://${resourceName}.openai.azure.com` : "") ||
    credentialEnv("AZURE_OPENAI_ENDPOINT") ||
    "";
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

  requireStrictCredential("azure", "credentials.azure.apiKey", apiKey);
  requireStrictCredential(
    "azure",
    "credentials.azure.endpoint",
    resourceOrigin,
  );
  // Same order as the legacy Azure constructor: the key, then the endpoint.
  if (!apiKey) {
    validateApiKey(createAzureAPIKeyConfig());
  }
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
