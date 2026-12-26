/**
 * Utility functions for AI provider management
 * Consolidated from providerUtils-fixed.ts
 */
import { AIProviderFactory } from "../core/factory.js";
import { logger } from "./logger.js";
import type {
  ProviderErrorLike,
  EnvVarValidationResult,
  NeurolinkCredentials,
} from "../types/index.js";
import {
  hasSuppliedCredentials,
  credentialEnv,
  credentialEnvSource,
  isStrictCredentials,
  missingCredentialError,
  scopedCredentials,
} from "./credentialPolicy.js";

import { ProviderHealthChecker } from "./providerHealth.js";
import {
  API_KEY_FORMATS,
  API_KEY_LENGTHS,
  PROJECT_ID_FORMAT,
  satisfiesFallbacks,
} from "./providerConfig.js";
import { getProviderRules } from "../providers/rules/registry.js";
import { ProviderFactory } from "../factories/providerFactory.js";
import { PROVIDER_DESCRIPTORS } from "../factories/providerDescriptors.js";

/**
 * Get the best available provider based on real-time availability checks
 * Enhanced version consolidated from providerUtils-fixed.ts
 * @param requestedProvider - Optional preferred provider name
 * @returns The best provider name to use
 */
export async function getBestProvider(
  requestedProvider?: string,
): Promise<string> {
  // Check requested provider FIRST - explicit user choice overrides defaults
  if (requestedProvider && requestedProvider !== "auto") {
    // For explicit provider requests, ALWAYS honor the request
    // Never override explicit provider selection with health-based fallbacks
    logger.debug(
      `[getBestProvider] Using explicitly requested provider: ${requestedProvider}`,
    );

    // ALWAYS return the explicitly requested provider
    return requestedProvider;
  }

  // Strict credentials: only a provider the caller supplied credentials for
  // can be chosen. The host's environment, DEFAULT_PROVIDER and local
  // runtimes are never consulted.
  if (isStrictCredentials()) {
    const supplied = suppliedProviders();
    if (supplied.length === 0) {
      throw missingCredentialError(
        "auto",
        "credentials for at least one provider",
      );
    }
    return supplied[0];
  }

  // Use health checker to get best available provider
  const healthyProvider = await ProviderHealthChecker.getBestHealthyProvider();

  if (healthyProvider) {
    logger.debug(
      `[getBestProvider] Selected healthy provider: ${healthyProvider}`,
    );
    return healthyProvider;
  }

  // Fallback to legacy provider checking if health system fails
  logger.warn(
    "[getBestProvider] Health system failed, falling back to legacy checking",
  );

  // Check for explicit default provider in env (only when no provider requested)
  if (
    process.env.DEFAULT_PROVIDER &&
    (await isProviderAvailable(process.env.DEFAULT_PROVIDER))
  ) {
    logger.debug(
      `[getBestProvider] Using default provider from env: ${process.env.DEFAULT_PROVIDER}`,
    );
    return process.env.DEFAULT_PROVIDER;
  }

  // Special case for Ollama - prioritize local when available
  if (
    (process.env.OLLAMA_BASE_URL || process.env.OLLAMA_API_BASE) &&
    process.env.OLLAMA_MODEL
  ) {
    try {
      if (await isProviderAvailable("ollama")) {
        logger.debug(`[getBestProvider] Prioritizing working local Ollama`);
        return "ollama"; // Prioritize working local AI
      }
    } catch {
      // Fall through to cloud providers
    }
  }

  // Order comes from ProviderDescriptor.autoSelectPriority (lower = tried
  // first); see providerDescriptors.ts and the catalog JSON.
  const providers = PROVIDER_DESCRIPTORS.filter(
    (d) => d.autoSelectPriority !== undefined,
  )
    .sort((a, b) => (a.autoSelectPriority ?? 0) - (b.autoSelectPriority ?? 0))
    .map((d) => d.name);

  for (const provider of providers) {
    if (await isProviderAvailable(provider)) {
      logger.debug(`[getBestProvider] Selected provider: ${provider}`);
      return provider;
    }
  }

  throw new Error(
    "No available AI providers. Please check your configurations.",
  );
}

/**
 * The providers the caller supplied usable credentials for, in auto-select
 * order (descriptors with an `autoSelectPriority` first, then the rest in
 * declaration order). Text providers only: a decision provider is never an
 * automatic choice for generate/stream.
 */
export function suppliedProviders(
  credentials: NeurolinkCredentials | undefined = scopedCredentials(),
): string[] {
  return PROVIDER_DESCRIPTORS.filter(
    (descriptor) =>
      (descriptor.inferenceKinds ?? ["generate"]).includes("generate") &&
      hasSuppliedCredentials(descriptor, credentials),
  )
    .map((descriptor, index) => ({ descriptor, index }))
    .sort(
      (a, b) =>
        (a.descriptor.autoSelectPriority ?? Number.MAX_SAFE_INTEGER) -
          (b.descriptor.autoSelectPriority ?? Number.MAX_SAFE_INTEGER) ||
        a.index - b.index,
    )
    .map(({ descriptor }) => descriptor.name as string);
}

/**
 * Check if a provider is truly available by performing a quick authentication test.
 * Enhanced function consolidated from providerUtils-fixed.ts
 * @param providerName - The name of the provider to check.
 * @returns True if the provider is available and authenticated.
 */
async function isProviderAvailable(providerName: string): Promise<boolean> {
  const descriptor = ProviderFactory.getDescriptor(providerName);
  if (isStrictCredentials()) {
    return (
      descriptor !== undefined &&
      hasSuppliedCredentials(descriptor, scopedCredentials())
    );
  }
  if (descriptor?.availabilityProbe === "service") {
    const modelVar = descriptor.envVars.model;
    const availability =
      await ProviderHealthChecker.checkFallbackProviderAvailability(
        descriptor.name,
        (modelVar ? process.env[modelVar] : undefined) ||
          descriptor.defaultModel,
      );
    return availability.available;
  }
  if (!hasProviderEnvVars(providerName)) {
    return false;
  }

  try {
    const provider = await AIProviderFactory.createProvider(providerName);
    await provider.generate({
      prompt: "test",
      maxTokens: 1,
      disableTools: true,
    });
    return true;
  } catch {
    return false;
  }
}

/** Provider spelling to its credential check, from credentials.json. */
const CREDENTIAL_CHECKS: Record<string, string> =
  getProviderRules("credentials").credentialChecks ?? {};

/**
 * Validate environment variable values for a provider
 * Addresses GitHub Copilot comment about adding environment variable validation
 * @param provider - Provider name to validate
 * @returns Validation result with detailed information
 */
export function validateProviderEnvVars(
  provider: string,
): EnvVarValidationResult {
  const result: EnvVarValidationResult = {
    isValid: true,
    missingVars: [],
    invalidVars: [],
    warnings: [],
  };

  const spelling = provider.toLowerCase();
  // Own keys only: a spelling such as "constructor" is not a provider.
  const check = Object.hasOwn(CREDENTIAL_CHECKS, spelling)
    ? CREDENTIAL_CHECKS[spelling]
    : undefined;
  if (check === undefined) {
    result.isValid = false;
    result.warnings.push(`Unknown provider: ${provider}`);
  } else if (check !== "none") {
    (Object.hasOwn(CREDENTIAL_VALIDATORS, check)
      ? CREDENTIAL_VALIDATORS[check]
      : undefined)?.(result);
  }

  result.isValid =
    result.missingVars.length === 0 && result.invalidVars.length === 0;
  return result;
}

/**
 * Validate AWS credentials with flexible validation
 * Note: AWS credential formats can vary, so validation is kept reasonably flexible
 */
function validateAwsCredentials(result: EnvVarValidationResult): void {
  const accessKeyId = credentialEnv("AWS_ACCESS_KEY_ID");
  const secretAccessKey = credentialEnv("AWS_SECRET_ACCESS_KEY");
  const region = process.env.AWS_REGION || process.env.AWS_DEFAULT_REGION;

  if (!accessKeyId) {
    result.missingVars.push("AWS_ACCESS_KEY_ID");
  } else if (!/^[A-Z0-9]{16,}$/.test(accessKeyId)) {
    // Flexible validation: at least 16 uppercase alphanumeric characters
    result.invalidVars.push(
      "AWS_ACCESS_KEY_ID (should be uppercase alphanumeric characters, typically 20 chars)",
    );
  }

  if (!secretAccessKey) {
    result.missingVars.push("AWS_SECRET_ACCESS_KEY");
  } else if (!/^[A-Za-z0-9+/]{30,}$/.test(secretAccessKey)) {
    // Flexible validation: at least 30 base64 characters (can vary in length)
    result.invalidVars.push(
      "AWS_SECRET_ACCESS_KEY (should be base64 characters, typically 40+ chars)",
    );
  }

  if (!region) {
    result.warnings.push("AWS_REGION not set, will use default region");
  }
}

/**
 * Validate Google Vertex credentials
 */
function validateVertexCredentials(result: EnvVarValidationResult): void {
  const projectId =
    process.env.GOOGLE_CLOUD_PROJECT_ID ||
    process.env.VERTEX_PROJECT_ID ||
    process.env.GOOGLE_VERTEX_PROJECT ||
    process.env.GOOGLE_CLOUD_PROJECT;

  const hasCredentials =
    credentialEnv("GOOGLE_APPLICATION_CREDENTIALS") ||
    credentialEnv("GOOGLE_SERVICE_ACCOUNT_KEY") ||
    (process.env.GOOGLE_AUTH_CLIENT_EMAIL &&
      credentialEnv("GOOGLE_AUTH_PRIVATE_KEY"));

  if (!projectId) {
    result.missingVars.push("GOOGLE_CLOUD_PROJECT_ID (or variant)");
  } else if (!PROJECT_ID_FORMAT.PATTERN.test(projectId)) {
    result.invalidVars.push(
      "Project ID format invalid (must be 6-30 lowercase letters, digits, hyphens)",
    );
  }

  if (!hasCredentials) {
    result.missingVars.push(
      "Google credentials (GOOGLE_APPLICATION_CREDENTIALS or explicit auth)",
    );
  }

  if (
    process.env.GOOGLE_AUTH_CLIENT_EMAIL &&
    !isValidEmail(process.env.GOOGLE_AUTH_CLIENT_EMAIL)
  ) {
    result.invalidVars.push("GOOGLE_AUTH_CLIENT_EMAIL (invalid email format)");
  }
}

/**
 * Validate OpenAI credentials
 */
function validateOpenAICredentials(result: EnvVarValidationResult): void {
  const apiKey = credentialEnv("OPENAI_API_KEY");

  if (!apiKey) {
    result.missingVars.push("OPENAI_API_KEY");
  } else if (!API_KEY_FORMATS.openai.test(apiKey)) {
    result.invalidVars.push(
      `OPENAI_API_KEY (should start with 'sk-' followed by ${API_KEY_LENGTHS.OPENAI_MIN}+ characters)`,
    );
  }
}

/**
 * Validate Anthropic credentials
 */
function validateAnthropicCredentials(result: EnvVarValidationResult): void {
  const apiKey = credentialEnv("ANTHROPIC_API_KEY");

  if (!apiKey) {
    result.missingVars.push("ANTHROPIC_API_KEY");
  } else if (!API_KEY_FORMATS.anthropic.test(apiKey)) {
    result.invalidVars.push(
      `ANTHROPIC_API_KEY (should start with 'sk-ant-' followed by ${API_KEY_LENGTHS.ANTHROPIC_MIN}+ characters)`,
    );
  }
}

/**
 * Validate Azure credentials
 */
function validateAzureCredentials(result: EnvVarValidationResult): void {
  const apiKey = credentialEnv("AZURE_OPENAI_API_KEY");
  const endpoint = process.env.AZURE_OPENAI_ENDPOINT;

  if (!apiKey) {
    result.missingVars.push("AZURE_OPENAI_API_KEY");
  } else if (!API_KEY_FORMATS.azure.test(apiKey)) {
    result.invalidVars.push(
      `AZURE_OPENAI_API_KEY (should be at least ${API_KEY_LENGTHS.AZURE_MIN} alphanumeric characters)`,
    );
  }

  if (!endpoint) {
    result.missingVars.push("AZURE_OPENAI_ENDPOINT");
  } else if (!isValidUrl(endpoint)) {
    result.invalidVars.push(
      "AZURE_OPENAI_ENDPOINT (should be a valid HTTPS URL)",
    );
  }
}

/**
 * Validate Google AI credentials
 */
function validateGoogleAICredentials(result: EnvVarValidationResult): void {
  const apiKey =
    credentialEnv("GOOGLE_AI_API_KEY") ||
    credentialEnv("GOOGLE_GENERATIVE_AI_API_KEY");

  if (!apiKey) {
    result.missingVars.push(
      "GOOGLE_AI_API_KEY (or GOOGLE_GENERATIVE_AI_API_KEY)",
    );
  } else if (!API_KEY_FORMATS["google-ai"].test(apiKey)) {
    result.invalidVars.push(
      `GOOGLE_AI_API_KEY (should be ${API_KEY_LENGTHS.GOOGLE_AI_EXACT} alphanumeric characters with dashes/underscores)`,
    );
  }
}

/**
 * Validate HuggingFace credentials
 */
function validateHuggingFaceCredentials(result: EnvVarValidationResult): void {
  const apiKey =
    credentialEnv("HUGGINGFACE_API_KEY") || credentialEnv("HF_TOKEN");

  if (!apiKey) {
    result.missingVars.push("HUGGINGFACE_API_KEY (or HF_TOKEN)");
  } else if (!API_KEY_FORMATS.huggingface.test(apiKey)) {
    result.invalidVars.push(
      `HUGGINGFACE_API_KEY (should start with 'hf_' followed by ${API_KEY_LENGTHS.HUGGINGFACE_EXACT} characters)`,
    );
  }
}

/**
 * Validate Mistral credentials
 */
function validateMistralCredentials(result: EnvVarValidationResult): void {
  const apiKey = credentialEnv("MISTRAL_API_KEY");

  if (!apiKey) {
    result.missingVars.push("MISTRAL_API_KEY");
  } else if (!API_KEY_FORMATS.mistral.test(apiKey)) {
    result.invalidVars.push(
      `MISTRAL_API_KEY (should be ${API_KEY_LENGTHS.MISTRAL_EXACT} alphanumeric characters)`,
    );
  }
}

/**
 * Helper function to validate email format
 */
function isValidEmail(email: string): boolean {
  const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
  return emailRegex.test(email);
}

/**
 * Helper function to validate URL format
 */
function isValidUrl(url: string): boolean {
  try {
    const parsedUrl = new URL(url);
    return parsedUrl.protocol === "https:";
  } catch {
    return false;
  }
}

/**
 * Check if a provider has the minimum required environment variables
 * NOTE: This only checks if variables exist, not if they're valid
 * For validation, use validateProviderEnvVars instead
 * @param provider - Provider name to check
 * @returns True if the provider has required environment variables
 */
export function hasProviderEnvVars(provider: string): boolean {
  const descriptor = ProviderFactory.getDescriptor(provider);
  if (!descriptor) {
    return false;
  }
  if (isStrictCredentials()) {
    // Strict credentials: "has its variables" means "the caller supplied it".
    return hasSuppliedCredentials(descriptor, scopedCredentials());
  }
  if (descriptor.envVars.optional || descriptor.localRuntime) {
    // Ollama / LiteLLM / LM Studio / llama.cpp: usable with defaults.
    return true;
  }
  const { apiKey, fallbacks, extraRequired, extraRequiredFallbacks } =
    descriptor.envVars;
  const hasPrimary =
    !!apiKey &&
    (!!credentialEnv(apiKey) ||
      (fallbacks ?? []).some((v) => !!credentialEnv(v)));
  if (!hasPrimary) {
    return false;
  }
  return (
    (extraRequired ?? []).every((v) => !!credentialEnv(v)) ||
    satisfiesFallbacks(extraRequiredFallbacks, credentialEnvSource())
  );
}

/**
 * Get available provider names
 * @returns Array of available provider names
 */
export function getAvailableProviders(): string[] {
  return PROVIDER_DESCRIPTORS.map((d) => d.name);
}

/**
 * Validate provider name
 * @param provider - Provider name to validate
 * @returns True if provider name is valid
 */
export function isValidProvider(provider: string): boolean {
  return getAvailableProviders().includes(provider.toLowerCase());
}

/**
 * Type guard for provider error
 */
export function isProviderError(error: unknown): error is ProviderErrorLike {
  return error instanceof Error && "provider" in error;
}

/** The code behind each credentials.json `credentialChecks` name. */
const CREDENTIAL_VALIDATORS: Record<
  string,
  (result: EnvVarValidationResult) => void
> = {
  aws: validateAwsCredentials,
  vertex: validateVertexCredentials,
  openai: validateOpenAICredentials,
  anthropic: validateAnthropicCredentials,
  azure: validateAzureCredentials,
  "google-ai": validateGoogleAICredentials,
  huggingface: validateHuggingFaceCredentials,
  mistral: validateMistralCredentials,
};
