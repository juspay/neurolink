[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / CatalogChatProfile

# Type Alias: CatalogChatProfile

> **CatalogChatProfile** = `object`

Optional companion file under catalog/chat/. The descriptor owns the public
credentials key, environment names, aliases and registry metadata. A profile
describes constructor and request behaviour only.

## Properties

### $schema?

> `optional` **$schema?**: `string`

---

### id

> **id**: [`CatalogChatId`](CatalogChatId.md)

---

### rules

> **rules**: [`CatalogChatRuleRefs`](CatalogChatRuleRefs.md)

---

### credentials

> **credentials**: `object`

#### apiKey

> **apiKey**: [`CatalogChatResolution`](CatalogChatResolution.md)

#### baseURL

> **baseURL**: [`CatalogChatResolution`](CatalogChatResolution.md)

#### keySource

> **keySource**: `"validated"` \| `"required"` \| `"placeholder"` \| `"required-pair"`

A placeholder names an existing local-runtime constant, never a secret.

#### urlSource

> **urlSource**: `"transport"` \| `"required-pair"` \| `"deployment"`

#### normalize?

> `optional` **normalize?**: `"canonical-openai-v1"` \| `"ensure-v1"`

#### auth

> **auth**: [`ProviderTransportAuth`](ProviderTransportAuth.md)\[`"scheme"`\]

#### refererEnv?

> `optional` **refererEnv?**: `string`

#### titleEnv?

> `optional` **titleEnv?**: `string`

---

### models

> **models**: `object`

#### default?

> `optional` **default?**: `string`

Omit to inherit the descriptor. An empty string enables discovery.

#### env?

> `optional` **env?**: `string`

#### fallbackModelName?

> `optional` **fallbackModelName?**: `string`

#### fallbackFrom?

> `optional` **fallbackFrom?**: `"default"` \| `"rules"`

#### fallbacks?

> `optional` **fallbacks?**: `string`[]

#### fallbacksEnv?

> `optional` **fallbacksEnv?**: `string`

#### embeddingDefault?

> `optional` **embeddingDefault?**: `string`

#### embeddingEnv?

> `optional` **embeddingEnv?**: `string`

---

### request?

> `optional` **request?**: `object`

#### completionBudget?

> `optional` **completionBudget?**: `"maxCompletionTokens"` \| `"deployment-override"`

#### omitMaxTokensFor?

> `optional` **omitMaxTokensFor?**: `"gemini25"`

#### reasoningOffForTools?

> `optional` **reasoningOffForTools?**: `boolean`

Send reasoning effort "none" with tools on models that require it.

#### responsesApiForTools?

> `optional` **responsesApiForTools?**: `boolean`

Send requests with tools to /responses on models that require it.

#### structuredOutputWithTools?

> `optional` **structuredOutputWithTools?**: `boolean`

#### streamingGenerateEnv?

> `optional` **streamingGenerateEnv?**: `string`

Generate uses SSE unless this variable is exactly 'false'.

#### tools?

> `optional` **tools?**: `"model-config"` \| `"discovered"`

#### timeoutEnv?

> `optional` **timeoutEnv?**: `string`

---

### discovery?

> `optional` **discovery?**: `object`

#### modelsCache?

> `optional` **modelsCache?**: `"litellm.models"` \| `"openrouter.models"`

#### modelInfoCache?

> `optional` **modelInfoCache?**: `"litellm.modelInfo"`

#### configurationModel?

> `optional` **configurationModel?**: `"resolved-or-default"` \| `"resolved-or-fallback"`

---

### validation?

> `optional` **validation?**: `"api-key"` \| `"models"` \| `"models-without-placeholder"`

---

### hooks?

> `optional` **hooks?**: [`CatalogChatHook`](CatalogChatHook.md)[]
