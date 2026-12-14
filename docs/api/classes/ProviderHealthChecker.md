[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / ProviderHealthChecker

# Class: ProviderHealthChecker

## Constructors

### Constructor

> **new ProviderHealthChecker**(): `ProviderHealthChecker`

#### Returns

`ProviderHealthChecker`

## Methods

### checkProviderHealth()

> `static` **checkProviderHealth**(`providerName`, `options?`): `Promise`\<[`ProviderHealthStatusOptions`](../type-aliases/ProviderHealthStatusOptions.md)\>

Check configuration and optional connectivity/model availability.
Ollama captures its endpoint/model once and records only probes that run;
a cache hit or missing configured model does not invent a transport failure.
Its cached result must match the current diagnostic revision/generation.

#### Parameters

##### providerName

[`AIProviderName`](../enumerations/AIProviderName.md)

##### options?

[`ProviderHealthCheckOptions`](../type-aliases/ProviderHealthCheckOptions.md) = `{}`

#### Returns

`Promise`\<[`ProviderHealthStatusOptions`](../type-aliases/ProviderHealthStatusOptions.md)\>

---

### getRequiredEnvironmentVariables()

> `static` **getRequiredEnvironmentVariables**(`providerName`): `string`[]

Get required environment variables for a provider.

Returns `[]` for providers with `descriptor.credentialsResolvedExternally
=== true` (Vertex, Bedrock, LiteLLM) — the check in
checkEnvironmentConfiguration() below ANDs every entry in the returned
list together, which can't express Vertex's file-OR-individual-creds-
OR-service-account auth, Bedrock's AWS SDK default provider chain
(profile / IAM role, no env vars at all), or LiteLLM's documented
zero-config local proxy. Their real requirement is validated by
checkProviderSpecificConfig()'s dedicated per-provider checks instead.
Naively deriving [apiKey, ...extraRequired] from the descriptor for
these three (as for the other providers) would make
checkEnvironmentConfiguration() push a false "missing environment
variables" issue — and therefore isHealthy=false — for legitimate
fallback-based Vertex auth, AWS_PROFILE/IAM-role Bedrock auth, and
unauthenticated local LiteLLM proxies. See hasProviderEnvVars() in
providerUtils.ts for the equivalent OR-aware check used for
auto-select gating. See `ProviderDescriptor.credentialsResolvedExternally`
(types/providers.ts) for the field's full documentation.

#### Parameters

##### providerName

`string`

#### Returns

`string`[]

---

### getApiKeyEnvironmentVariable()

> `static` **getApiKeyEnvironmentVariable**(`providerName`): `string`

Get API key environment variable for a provider.

Dead code at its sole call site today (checkApiKeyValidity() early-
returns for VERTEX/OLLAMA/BEDROCK/LITELLM before reaching this), but
now `static` (public) so a future direct caller is plausible — hence
the two intentional diffs from the original hand-written switch are
documented here rather than left silent:

- vertex: old switch returned "GOOGLE_APPLICATION_CREDENTIALS"
  (one of several valid auth vars); the descriptor's `envVars.apiKey`
  is "GOOGLE_CLOUD_PROJECT_ID" instead — the actual identity var for
  the provider, not one specific credential-supply mechanism.
- ollama: old switch returned "OLLAMA_BASE_URL"; the descriptor has
  no `envVars.apiKey` for ollama (it's a local, unauthenticated
  runtime), so this now returns "".
  Both are kept deliberately (semantically truer identity vars) rather
  than reproduced byte-for-byte from the old switch.

#### Parameters

##### providerName

`string`

#### Returns

`string`

---

### validateApiKeyFormat()

> `static` **validateApiKeyFormat**(`providerName`, `apiKey`): `boolean`

Validate API key format for a provider

#### Parameters

##### providerName

`string`

##### apiKey

`string`

#### Returns

`boolean`

---

### getProviderHealthEndpoint()

> `static` **getProviderHealthEndpoint**(`providerName`): `string` \| `null`

Get health check endpoint for connectivity testing

#### Parameters

##### providerName

`string`

#### Returns

`string` \| `null`

---

### checkVertexAnthropicSupport()

> `static` **checkVertexAnthropicSupport**(): `Promise`\<\{ `isSupported`: `boolean`; `hasCreateVertexAnthropic`: `boolean`; `hasCorrectTypes`: `boolean`; `hasValidProject`: `boolean`; `hasRegionalSupport`: `boolean`; `hasNetworkAccess`: `boolean`; `hasAnthropicModels`: `boolean`; `authentication`: \{ `isValid`: `boolean`; `method`: `string`; `issues`: `string`[]; \}; `projectConfiguration`: \{ `isValid`: `boolean`; `projectId`: `string` \| `undefined`; `region`: `string` \| `undefined`; `issues`: `string`[]; \}; `modelSupport`: \{ `availableModels`: `string`[]; `recommendedModels`: `string`[]; `deprecatedModels`: `string`[]; \}; `recommendations`: `string`[]; `troubleshooting`: `string`[]; \}\>

Check if Vertex AI supports Anthropic models (dual provider architecture)

#### Returns

`Promise`\<\{ `isSupported`: `boolean`; `hasCreateVertexAnthropic`: `boolean`; `hasCorrectTypes`: `boolean`; `hasValidProject`: `boolean`; `hasRegionalSupport`: `boolean`; `hasNetworkAccess`: `boolean`; `hasAnthropicModels`: `boolean`; `authentication`: \{ `isValid`: `boolean`; `method`: `string`; `issues`: `string`[]; \}; `projectConfiguration`: \{ `isValid`: `boolean`; `projectId`: `string` \| `undefined`; `region`: `string` \| `undefined`; `issues`: `string`[]; \}; `modelSupport`: \{ `availableModels`: `string`[]; `recommendedModels`: `string`[]; `deprecatedModels`: `string`[]; \}; `recommendations`: `string`[]; `troubleshooting`: `string`[]; \}\>

---

### initializeBackgroundHealthChecks()

> `static` **initializeBackgroundHealthChecks**(): `void`

Initialize health checks in the background (NON-BLOCKING)
Starts background health monitoring without blocking initialization

#### Returns

`void`

---

### clearHealthCache()

> `static` **clearHealthCache**(`providerName?`): `void`

Clear cached health and failure state for one provider or every provider.
Clearing Ollama removes all endpoint/model cache entries and explicitly
advances diagnostic generation so older in-flight permits cannot commit.

#### Parameters

##### providerName?

[`AIProviderName`](../enumerations/AIProviderName.md)

#### Returns

`void`

---

### checkFallbackProviderAvailability()

> `static` **checkFallbackProviderAvailability**(`providerName`, `model`): `Promise`\<\{ `available`: `boolean`; `reason?`: `string`; \}\>

#### Parameters

##### providerName

`string`

##### model

`string`

#### Returns

`Promise`\<\{ `available`: `boolean`; `reason?`: `string`; \}\>

---

### getBestHealthyProvider()

> `static` **getBestHealthyProvider**(`preferredProviders?`): `Promise`\<`string` \| `null`\>

Get the best healthy provider from a list of options (NON-BLOCKING)
Prioritizes healthy providers over configured but unhealthy ones
Uses fast, cached health checks to avoid blocking initialization

#### Parameters

##### preferredProviders?

`string`[] = `...`

#### Returns

`Promise`\<`string` \| `null`\>

---

### checkAllProvidersHealth()

> `static` **checkAllProvidersHealth**(`options?`): `Promise`\<[`ProviderHealthStatusOptions`](../type-aliases/ProviderHealthStatusOptions.md)[]\>

Get health status for all registered providers.

Membership: every descriptor in PROVIDER_DESCRIPTORS EXCEPT those that
explicitly opt out via `excludeFromHealthSweep` (none currently do).
Before issue #1305's fix, membership was implicit opt-IN via
`defaultHealthSweepPriority`, which only 8 of ~38 descriptors carried —
every other registered provider was silently invisible to this sweep,
including anything a caller had actually configured and could use.

Order: `defaultHealthSweepPriority` still decides ORDER for the
providers that set it (lower = first — order is behaviour for
first-healthy-wins callers like `getBestHealthyProvider`); everything
else sorts after them, in PROVIDER_DESCRIPTORS's own declaration order
(Array.prototype.sort is stable, so ties never reshuffle).

Checks run through a worker pool of at most
MAX_CONCURRENT_HEALTH_CHECKS, so a full sweep of every provider can't
fire dozens of concurrent requests at once when a caller opts into
`includeConnectivityTest`, and no check waits on a slower one beside
it.

#### Parameters

##### options?

[`ProviderHealthCheckOptions`](../type-aliases/ProviderHealthCheckOptions.md) = `{}`

#### Returns

`Promise`\<[`ProviderHealthStatusOptions`](../type-aliases/ProviderHealthStatusOptions.md)[]\>

---

### getHealthSummary()

> `static` **getHealthSummary**(`healthStatuses`): `object`

Get a summary of provider health

#### Parameters

##### healthStatuses

[`ProviderHealthStatusOptions`](../type-aliases/ProviderHealthStatusOptions.md)[]

#### Returns

`object`

##### total

> **total**: `number`

##### healthy

> **healthy**: `number`

##### configured

> **configured**: `number`

##### hasIssues

> **hasIssues**: `number`

##### healthyProviders

> **healthyProviders**: `string`[]

##### unhealthyProviders

> **unhealthyProviders**: `string`[]
