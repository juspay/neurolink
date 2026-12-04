/**
 * Which key a dashboard call runs on. A user who stored a key for the chosen
 * provider gets it as that provider's per-request `credentials` slice
 * (`{ [credentialsKey]: { apiKey, ...extra } }`), which `generate()` /
 * `stream()` prefer over the environment; the call then bypasses the budget.
 * Everyone else runs on the house key and the budget decides.
 *
 * A custom OpenAI-compatible endpoint the user saved is stored as a key under
 * `custom:<slug>`, with its display name and base URL as extras. A call that
 * names it runs on NeuroLink's `openai-compatible` provider with
 * `credentials.openaiCompatible = { apiKey, baseURL }`; it is the user's own,
 * so it bypasses the budget too.
 *
 * Text-to-speech handlers (`elevenlabs`, `cartesia`, …) have no provider
 * descriptor: they live in the media handler catalog, not in
 * `PROVIDER_DESCRIPTORS`. They are resolved here too, so a key stored under a
 * handler's id comes back as a slice keyed by that id, which the TTS route
 * hands to a handler built for the one request.
 */

import type {
  DashboardCredentialsResolution,
  DashboardCustomEndpoint,
  DashboardResolvedEndpoint,
  NeurolinkCredentials,
} from "../../types/index.js";
import { ProviderFactory } from "../../factories/providerFactory.js";
import { logger } from "../../utils/logger.js";
import {
  isKeylessProvider,
  isUsableOwnKey,
  KEYLESS_PLACEHOLDER_KEY,
} from "./ownKeyPolicy.js";
import type { DashboardStore } from "./store/dashboardStore.js";
import { resolveTtsProvider } from "./tts.js";

/** The prefix of a custom endpoint's provider id. */
export const CUSTOM_PROVIDER_PREFIX = "custom:";

const SLUG_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$/;

/** The slug of `custom:<slug>`, or `undefined` when `provider` is not a well-formed custom id. */
export function customSlugOf(provider: string): string | undefined {
  if (!provider.startsWith(CUSTOM_PROVIDER_PREFIX)) {
    return undefined;
  }
  const slug = provider.slice(CUSTOM_PROVIDER_PREFIX.length);
  return SLUG_PATTERN.test(slug) ? slug : undefined;
}

/**
 * The providers `userId` stored a key for that counts as their own (see
 * `ownKeyPolicy.ts`); custom endpoints are not included. A row that does not
 * count runs on the house key, so it is left out of anything that says which
 * providers bypass the budget.
 */
export async function usableOwnKeyProviders(
  store: DashboardStore,
  userId: string,
): Promise<string[]> {
  const usable: string[] = [];
  for (const provider of await store.keys.providers(userId)) {
    if (provider.startsWith(CUSTOM_PROVIDER_PREFIX)) {
      continue;
    }
    const descriptor = ProviderFactory.getDescriptor(provider);
    const stored = await store.keys.getDecrypted(userId, provider);
    if (
      stored &&
      isUsableOwnKey(provider, descriptor, stored.apiKey, stored.extra)
    ) {
      usable.push(provider);
    }
  }
  return usable;
}

/** A slug for a display name: lower-case letters, digits and dashes. */
export function slugifyEndpointName(name: string): string | undefined {
  const slug = name
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40)
    .replace(/-+$/g, "");
  return SLUG_PATTERN.test(slug) ? slug : undefined;
}

export class DashboardCredentialsResolver {
  constructor(private readonly store: DashboardStore) {}

  /** The canonical provider name a request may use, or `null` for an unknown one. */
  canonicalProvider(provider: string): string | null {
    return (
      ProviderFactory.getDescriptor(provider)?.name ??
      resolveTtsProvider(provider)?.id ??
      null
    );
  }

  async resolve(
    userId: string,
    provider: string,
  ): Promise<DashboardCredentialsResolution> {
    const descriptor = ProviderFactory.getDescriptor(provider);
    const tts = descriptor ? undefined : resolveTtsProvider(provider);
    const name = descriptor?.name ?? tts?.id;
    if (!name) {
      return { source: "house" };
    }
    const own = await this.store.keys.getDecrypted(userId, name);
    if (!own || !isUsableOwnKey(name, descriptor, own.apiKey, own.extra)) {
      return { source: "house" };
    }
    const slice: Record<string, string> = { ...own.extra };
    delete slice.name;
    if (own.apiKey.length > 0) {
      slice.apiKey = own.apiKey;
    } else if (descriptor && isKeylessProvider(descriptor)) {
      // The client would otherwise fill the key from the environment and send
      // the house key to the user's base URL.
      slice.apiKey = KEYLESS_PLACEHOLDER_KEY;
    }
    logger.debug("[Dashboard] using the user's own key", { provider: name });
    return {
      source: "own",
      credentials: { [descriptor?.credentialsKey ?? name]: slice },
    };
  }

  /** `resolve()` typed for a `generate()` / `stream()` call's `credentials`. */
  async resolveForCall(
    userId: string,
    provider: string,
  ): Promise<{ credentials?: NeurolinkCredentials; source: "own" | "house" }> {
    const resolution = await this.resolve(userId, provider);
    return resolution.source === "own"
      ? {
          source: "own",
          credentials: resolution.credentials as NeurolinkCredentials,
        }
      : { source: "house" };
  }

  /** The user's own slice for `provider` (`apiKey`, `baseURL`), or `undefined` on the house key. */
  async ownSlice(
    userId: string,
    provider: string,
  ): Promise<{ apiKey?: string; baseURL?: string } | undefined> {
    const resolution = await this.resolve(userId, provider);
    if (resolution.source !== "own") {
      return undefined;
    }
    const slice = Object.values(resolution.credentials)[0] ?? {};
    return {
      ...(slice.apiKey && slice.apiKey !== KEYLESS_PLACEHOLDER_KEY
        ? { apiKey: slice.apiKey }
        : {}),
      ...(slice.baseURL ? { baseURL: slice.baseURL } : {}),
    };
  }

  /** See `usableOwnKeyProviders()`. */
  async ownKeyProviders(userId: string): Promise<string[]> {
    return usableOwnKeyProviders(this.store, userId);
  }

  /** The user's saved custom endpoints, as the browser may see them. */
  async customEndpoints(userId: string): Promise<DashboardCustomEndpoint[]> {
    const keys = await this.store.keys.list(userId);
    const endpoints: DashboardCustomEndpoint[] = [];
    for (const key of keys) {
      const slug = customSlugOf(key.provider);
      if (!slug || !key.baseURL) {
        continue;
      }
      endpoints.push({
        id: key.provider,
        slug,
        name: key.name ?? slug,
        baseURL: key.baseURL,
        last4: key.last4,
        createdAt: key.createdAt,
      });
    }
    return endpoints;
  }

  /** One saved custom endpoint with its key, or `undefined` when the user has none by that id. */
  async customEndpoint(
    userId: string,
    provider: string,
  ): Promise<DashboardResolvedEndpoint | undefined> {
    const slug = customSlugOf(provider);
    if (!slug) {
      return undefined;
    }
    const stored = await this.store.keys.getDecrypted(
      userId,
      `${CUSTOM_PROVIDER_PREFIX}${slug}`,
    );
    const baseURL = stored?.extra.baseURL;
    if (!stored || !baseURL) {
      return undefined;
    }
    return {
      id: `${CUSTOM_PROVIDER_PREFIX}${slug}`,
      name: stored.extra.name ?? slug,
      baseURL,
      ...(stored.apiKey.length > 0 ? { apiKey: stored.apiKey } : {}),
    };
  }
}
