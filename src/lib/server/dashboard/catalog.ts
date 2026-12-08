/**
 * `GET /api/dashboard/catalog`: every provider the package knows, with what
 * it serves, whether it is configured here, its last known health and its
 * models; the decision and speech-to-text providers with their defaults; and
 * the notices the Home page shows about what runs on defaults. Built from the
 * descriptor tables, so a provider added to the package appears here with no
 * edit, and never from a live probe: health is whatever the health checker
 * cached, else "unknown".
 */

import type { NeuroLink } from "../../neurolink.js";
import type {
  DashboardCatalog,
  DashboardDecisionProviderInfo,
  DashboardInferenceKind,
  DashboardProviderHealth,
  DashboardProviderInfo,
  DashboardSttProviderInfo,
  DashboardUserKey,
  NeurolinkCredentials,
  ProviderDescriptor,
} from "../../types/index.js";
import { DEFAULT_INFERENCE_KINDS } from "../../types/index.js";
import { AIProviderName } from "../../constants/enums.js";
import {
  DECISION_PROVIDERS,
  isDecisionProviderConfigured,
  PROVIDER_DESCRIPTORS,
  resolveDefaultDecisionProvider,
} from "../../factories/providerDescriptors.js";
import {
  isSTTProviderConfigured,
  resolveDefaultSTTProvider,
  STT_PROVIDER_DESCRIPTORS,
} from "../../factories/sttDescriptors.js";
import { resolveDecisionLimitsReading } from "../../utils/decisionLimits.js";
import { ProviderHealthChecker } from "../../utils/providerHealth.js";
import { hasProviderEnvVars } from "../../utils/providerUtils.js";
import { customSlugOf, usableOwnKeyProviders } from "./credentialsResolver.js";
import { isKeylessProvider, isUsableOwnKey } from "./ownKeyPolicy.js";
import {
  acceptsBaseUrl,
  houseApiKeyOf,
  houseBaseUrlOf,
  peekProviderAvailability,
  staticModelsOf,
} from "./providerModels.js";
import type { DashboardStore } from "./store/dashboardStore.js";

/** The providers that implement `embed()` / `embedMany()` natively. */
const EMBEDDING_PROVIDERS: ReadonlySet<string> = new Set<string>([
  AIProviderName.OPENAI,
  AIProviderName.GOOGLE_AI,
  AIProviderName.VERTEX,
  AIProviderName.BEDROCK,
  AIProviderName.COHERE,
  AIProviderName.OLLAMA,
  AIProviderName.LITELLM,
  AIProviderName.VOYAGE,
  AIProviderName.JINA,
]);

/** Embedding-only descriptors still say `generate`/`stream` by default; their kinds are embeddings alone. */
const EMBEDDING_ONLY_PROVIDERS: ReadonlySet<string> = new Set<string>([
  AIProviderName.VOYAGE,
  AIProviderName.JINA,
]);

function kindsOf(descriptor: ProviderDescriptor): DashboardInferenceKind[] {
  const declared = descriptor.inferenceKinds ?? DEFAULT_INFERENCE_KINDS;
  const kinds: DashboardInferenceKind[] = EMBEDDING_ONLY_PROVIDERS.has(
    descriptor.name,
  )
    ? []
    : [...declared];
  if (EMBEDDING_PROVIDERS.has(descriptor.name)) {
    kinds.push("embed");
  }
  return kinds;
}

function healthOf(
  descriptor: ProviderDescriptor,
  configured: boolean,
): { health: DashboardProviderHealth; note?: string } {
  if (!configured) {
    return {
      health: "unconfigured",
      note:
        (descriptor.envVars.optional || descriptor.localRuntime) &&
        descriptor.envVars.baseURL
          ? `not set up (${descriptor.envVars.baseURL})`
          : descriptor.envVars.apiKey
            ? `no key (${descriptor.envVars.apiKey})`
            : "not configured",
    };
  }
  const cached = ProviderHealthChecker.peekCachedHealth(descriptor.name);
  if (!cached) {
    return { health: "unknown" };
  }
  const age = Math.max(0, Date.now() - cached.lastChecked.getTime());
  const minutes = Math.round(age / 60_000);
  const when = minutes < 1 ? "just now" : `${minutes} min ago`;
  if (cached.isHealthy) {
    return {
      health: "live",
      note: cached.warning
        ? `${cached.warning} · ${when}`
        : `healthy · ${when}`,
    };
  }
  if (cached.error) {
    return { health: "down", note: `${cached.error} · ${when}` };
  }
  return {
    health: "degraded",
    note: `${cached.warning ?? cached.configurationIssues[0] ?? "issues reported"} · ${when}`,
  };
}

function defaultModelOf(descriptor: ProviderDescriptor): string | undefined {
  const fromEnv = descriptor.envVars.model
    ? process.env[descriptor.envVars.model]?.trim()
    : undefined;
  if (fromEnv) {
    return fromEnv;
  }
  return descriptor.defaultModel.length > 0
    ? descriptor.defaultModel
    : undefined;
}

/**
 * Whether the house environment really sets `descriptor` up. A keyless
 * provider (a local runtime, LiteLLM, anything `envVars.optional`) counts only
 * when its base URL or key variable is set explicitly: `hasProviderEnvVars()`
 * calls it usable on defaults, which a dashboard must not offer, because
 * nothing may be listening on the default port. Key-based providers keep the
 * shared rule.
 */
export function isHouseConfigured(descriptor: ProviderDescriptor): boolean {
  if (descriptor.envVars.optional || descriptor.localRuntime) {
    return (
      houseBaseUrlOf(descriptor) !== undefined ||
      houseApiKeyOf(descriptor) !== undefined
    );
  }
  return hasProviderEnvVars(descriptor.name);
}

function providerInfo(
  descriptor: ProviderDescriptor,
  ownKeyProviders: ReadonlySet<string>,
): DashboardProviderInfo {
  const ownKey = ownKeyProviders.has(descriptor.name);
  const house = isHouseConfigured(descriptor);
  const configured = house || ownKey;
  const { health, note } = healthOf(descriptor, configured);
  const defaultModel = defaultModelOf(descriptor);
  const models = staticModelsOf(descriptor);
  return {
    id: descriptor.name,
    name: descriptor.name,
    kinds: kindsOf(descriptor),
    configured,
    health: ownKey && health === "unconfigured" ? "unknown" : health,
    ...(note && !(ownKey && health === "unconfigured") ? { note } : {}),
    ...(defaultModel ? { defaultModel } : {}),
    models,
    ownKey,
    ...(ownKey
      ? { origin: "yours" as const }
      : house
        ? { origin: "server" as const }
        : {}),
    ...(acceptsBaseUrl(descriptor) ? { acceptsBaseURL: true } : {}),
    ...(isKeylessProvider(descriptor) ? { keyless: true } : {}),
  };
}

/** A custom endpoint the user saved, as a selectable text provider. */
function customProviderInfo(
  key: DashboardUserKey,
): DashboardProviderInfo | undefined {
  const slug = customSlugOf(key.provider);
  if (!slug || !key.baseURL) {
    return undefined;
  }
  return {
    id: key.provider,
    name: key.name ?? slug,
    kinds: ["generate", "stream"],
    configured: true,
    health: "unknown",
    note: "your endpoint",
    models: [],
    ownKey: true,
    origin: "yours",
    custom: true,
    acceptsBaseURL: true,
    baseURL: key.baseURL,
  };
}

/**
 * One decision provider as the catalog and the Decide surface list it.
 * `credentials` are the user's own keys as per-call credentials, so a
 * provider the user configured for themselves reads as configured.
 */
export function decisionProviderInfo(
  descriptor: ProviderDescriptor,
  defaultName: string | undefined,
  credentials?: NeurolinkCredentials,
): DashboardDecisionProviderInfo {
  const model = defaultModelOf(descriptor);
  // The `decisionLimits()` reading for the model a call would send, so the
  // per-model window (Laya's 768 on `typed-decisions`) is shown, not the base
  // figure the descriptor keeps for an unlisted model.
  const limits = resolveDecisionLimitsReading(
    descriptor,
    model ?? descriptor.defaultModel,
  );
  return {
    id: descriptor.name,
    name: descriptor.name,
    configured: isDecisionProviderConfigured(descriptor, credentials),
    isDefault: descriptor.name === defaultName,
    ...(model ? { model } : {}),
    ...(limits
      ? {
          limits: {
            maxStateTokens: limits.maxStateTokens,
            ...(limits.maxQuestions !== undefined
              ? { maxQuestions: limits.maxQuestions }
              : {}),
            ...(limits.enforcedLocally ? {} : { advisory: true }),
            ...(limits.media
              ? {
                  media: {
                    maxImages: limits.media.maxImages,
                    video: limits.media.video === true,
                    audio: limits.media.audio !== undefined,
                  },
                }
              : {}),
          },
        }
      : {}),
  };
}

/** Assemble the catalog for `userId`: the user's own keys mark providers `ownKey` and configured. */
export async function buildCatalog(
  neurolink: NeuroLink,
  userId: string,
  store: DashboardStore,
): Promise<DashboardCatalog> {
  // `neurolink` stays in the signature for per-instance state (registered
  // custom providers, instance credentials); the descriptor tables it reads
  // now are process-wide.
  void neurolink;
  const ownKeys = await store.keys.list(userId);
  const ownKeyProviders = new Set(await usableOwnKeyProviders(store, userId));

  const providers = PROVIDER_DESCRIPTORS.filter(
    (descriptor) => !DECISION_PROVIDERS.includes(descriptor),
  ).map((descriptor) => providerInfo(descriptor, ownKeyProviders));
  for (const key of ownKeys) {
    const custom = customProviderInfo(key);
    if (custom) {
      providers.push(custom);
    }
  }
  // What is already known about whether each configured provider can serve
  // this user now (a recent refusal, a cached listing); never a probe.
  for (const info of providers) {
    if (!info.configured) {
      continue;
    }
    const descriptor = info.custom
      ? undefined
      : PROVIDER_DESCRIPTORS.find((d) => d.name === info.id);
    let own: { apiKey?: string; baseURL?: string } | undefined;
    if (info.ownKey) {
      const stored = await store.keys.getDecrypted(userId, info.id);
      if (
        stored &&
        (info.custom ||
          isUsableOwnKey(info.id, descriptor, stored.apiKey, stored.extra))
      ) {
        own = {
          ...(stored.apiKey.length > 0 ? { apiKey: stored.apiKey } : {}),
          ...(stored.extra.baseURL ? { baseURL: stored.extra.baseURL } : {}),
        };
      }
    }
    const known = peekProviderAvailability({
      providerId: info.id,
      ...(descriptor ? { descriptor } : {}),
      ...(own ? { own } : {}),
      operator: false,
    });
    if (known) {
      info.available = known.available;
      if (known.reason) {
        info.unavailableReason = known.reason;
      }
    }
  }

  const defaultDecision = resolveDefaultDecisionProvider();
  const decisionProviders = DECISION_PROVIDERS.map((descriptor) =>
    decisionProviderInfo(descriptor, defaultDecision),
  );

  const defaultStt = resolveDefaultSTTProvider();
  const sttProviders: DashboardSttProviderInfo[] = STT_PROVIDER_DESCRIPTORS.map(
    (descriptor) => ({
      id: descriptor.name,
      name: descriptor.label,
      configured: isSTTProviderConfigured(descriptor.name),
      isDefault: descriptor.name === defaultStt,
      streaming: descriptor.capabilities.streaming === "native",
    }),
  );

  const defaultsNotice: string[] = [];
  const textConfigured = providers.filter(
    (p) => p.configured && p.kinds.includes("generate"),
  );
  if (textConfigured.length === 0) {
    defaultsNotice.push(
      "No text provider is configured on this server; chat and agents cannot run until a house key is set or you add your own key in Settings.",
    );
  }
  if (!defaultDecision) {
    defaultsNotice.push(
      "No decision provider is configured; model routing, context relevance, tool routing and transcript correction run without decisions, exactly as before.",
    );
  } else {
    defaultsNotice.push(`Decisions run on ${defaultDecision} by default.`);
  }
  const sttDefault = STT_PROVIDER_DESCRIPTORS.find(
    (d) => d.name === defaultStt,
  );
  if (sttDefault?.capabilities.local) {
    defaultsNotice.push(
      `Speech-to-text runs on the built-in local ${sttDefault.label} engine; no cloud STT key is configured.`,
    );
  } else if (sttDefault) {
    defaultsNotice.push(
      `Speech-to-text runs on ${sttDefault.label} by default.`,
    );
  }

  return {
    providers,
    decisionProviders,
    sttProviders,
    defaultsNotice,
    generatedAt: new Date().toISOString(),
  };
}
