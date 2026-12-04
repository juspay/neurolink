/**
 * When a key a user stored counts as their own. A row that does not is
 * refused when it is saved and treated as absent when it is read, so the call
 * runs on the house key behind the budget instead.
 *
 * The provider clients fill every credential field the per-call slice leaves
 * out from the environment. A row that carries a base URL but no secret would
 * therefore send the house secret to an address the user chose, and a row
 * whose secret the provider does not read would run on the house account with
 * the budget skipped. So:
 *
 * - A keyed provider needs its secret in `apiKey`.
 * - A keyless provider (a local runtime, LiteLLM) needs its own base URL: on
 *   the house endpoint it is not the user's, whatever key it carries. When it
 *   has no key, a placeholder is sent so the client's environment fallback
 *   (`OLLAMA_API_KEY`, `LITELLM_API_KEY`, …) never reaches the user's URL.
 * - Bedrock and SageMaker authenticate with an AWS key pair, which a stored
 *   own key cannot carry sealed; they run on the house account only.
 * - Vertex writes a per-call key, project and location into `process.env`,
 *   so one person's key would carry over to later calls on the house account;
 *   it runs on the house account only until its client stops doing that.
 * - Extras are limited to a base URL and a few non-secret settings. Anything
 *   else (a second secret stored in clear, another URL that skips the base-URL
 *   check, a field that moves the provider onto ambient credentials, such as
 *   Vertex's `projectId`) is refused.
 */

import type { ProviderDescriptor } from "../../types/index.js";
import { AIProviderName } from "../../constants/enums.js";

/** Sent as the key of a keyless own endpoint stored without one. */
export const KEYLESS_PLACEHOLDER_KEY = "not-needed";

/** The non-secret extras an own key may carry besides `baseURL`, with the shape each must have. */
const SETTING_PATTERNS: Readonly<Record<string, RegExp>> = {
  resourceName: /^[A-Za-z0-9][A-Za-z0-9-]{0,62}$/,
  deploymentName: /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/,
  apiVersion: /^[A-Za-z0-9][A-Za-z0-9._-]{0,31}$/,
  accountId: /^[A-Za-z0-9]{1,64}$/,
  region: /^[A-Za-z0-9][A-Za-z0-9-]{0,31}$/,
};

/** Providers whose credentials a dashboard own key cannot carry. */
const NO_OWN_KEY: ReadonlySet<string> = new Set<string>([
  AIProviderName.AZURE,
  AIProviderName.BEDROCK,
  AIProviderName.SAGEMAKER,
  AIProviderName.VERTEX,
]);

/** A provider that runs with no key: a local runtime, or one with a documented non-secret default. */
export function isKeylessProvider(descriptor: ProviderDescriptor): boolean {
  return descriptor.envVars.optional === true || descriptor.localRuntime;
}

/**
 * Why a stored key for `descriptor` (`undefined` for a text-to-speech handler)
 * cannot be the user's own, or `undefined` when it can. `extra` is the row's
 * extras after the base URL was normalised to `baseURL`.
 */
export function ownKeyRefusal(
  provider: string,
  descriptor: ProviderDescriptor | undefined,
  apiKey: string,
  extra: Readonly<Record<string, string>>,
): string | undefined {
  if (NO_OWN_KEY.has(provider)) {
    if (provider === AIProviderName.VERTEX) {
      return `${provider} cannot take a per-person key safely yet; it runs on the server's account`;
    }
    if (provider === AIProviderName.AZURE) {
      return `${provider} always calls the server's own Azure resource (AZURE_OPENAI_ENDPOINT), so a per-person key would be sent there; it runs on the server's account`;
    }
    return `${provider} authenticates with an AWS key pair, which cannot be stored as an own key; it runs on the server's account`;
  }
  for (const [field, value] of Object.entries(extra)) {
    if (field === "baseURL") {
      continue;
    }
    const pattern = SETTING_PATTERNS[field];
    if (!pattern) {
      return `the field "${field}" cannot be stored with a key`;
    }
    if (!pattern.test(value)) {
      return `the field "${field}" is not a valid value`;
    }
  }
  const hasKey = apiKey.length > 0;
  const hasBaseUrl = (extra.baseURL ?? "").length > 0;
  if (descriptor && isKeylessProvider(descriptor)) {
    return hasBaseUrl
      ? undefined
      : `${provider} needs its own base URL to run as yours; without one it runs on the server's endpoint`;
  }
  return hasKey ? undefined : "apiKey is required";
}

/** Whether a stored row counts as the user's own key. */
export function isUsableOwnKey(
  provider: string,
  descriptor: ProviderDescriptor | undefined,
  apiKey: string,
  extra: Readonly<Record<string, string>>,
): boolean {
  return ownKeyRefusal(provider, descriptor, apiKey, extra) === undefined;
}
