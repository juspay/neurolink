[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / ProviderRulesFile

# Type Alias: ProviderRulesFile

> **ProviderRulesFile** = `object`

## Properties

### $schema?

> `optional` **$schema?**: `string`

---

### topicNotes?

> `optional` **topicNotes?**: `Record`\<`string`, `string`\>

Notes on a topic rules file's entries, by key.

---

### transport?

> `optional` **transport?**: `Record`\<`string`, [`ProviderTransport`](ProviderTransport.md)\>

Default endpoint and key presentation, by provider.

---

### vertexHosts?

> `optional` **vertexHosts?**: `object`

Vertex AI REST hosts; `regional` holds `{location}`.

#### global

> **global**: `string`

#### regional

> **regional**: `string`

---

### healthCheckModels?

> `optional` **healthCheckModels?**: `Record`\<`string`, `string`[]\>

Models the health report lists, by provider.

---

### healthCheckModelEnv?

> `optional` **healthCheckModelEnv?**: `Record`\<`string`, `string`\>

An env var whose value is listed first, by provider.

---

### cacheDurationsMs?

> `optional` **cacheDurationsMs?**: `Record`\<`string`, `number`\>

Cache lifetimes for discovered values, by `provider.what`.

---

### anthropicCacheBreakpoints?

> `optional` **anthropicCacheBreakpoints?**: `object`

Anthropic prompt-cache marker limit.

#### max

> **max**: `number`

---

### toolSupportFallback?

> `optional` **toolSupportFallback?**: `Record`\<`string`, `string`[]\>

Tool-capable model substrings used when discovery failed, by provider.

---

### vertexLocation?

> `optional` **vertexLocation?**: `object`

Vertex location env vars and the global location name.

#### globalEnv

> **globalEnv**: `string`

#### imageEnv

> **imageEnv**: `string`

#### global

> **global**: `string`

---

### vertexMaxTokensIssues?

> `optional` **vertexMaxTokensIssues?**: `string`[]

Vertex models that mishandle maxTokens, when the model config has none.

---

### imageModels?

> `optional` **imageModels?**: `Record`\<`string`, [`ProviderImageModelRule`](ProviderImageModelRule.md)[]\>

Image model rules (case-sensitive, first match wins), by provider.

---

### imageModelDefaults?

> `optional` **imageModelDefaults?**: `Record`\<`string`, \{ `maxN`: `number`; `size`: `string`; \}\>

Image settings for an unmatched model, by provider.

---

### imagePaths?

> `optional` **imagePaths?**: `Record`\<`string`, `object`[]\>

Image URL path per model (case-sensitive, first match wins), by provider.

---

### embeddingKinds?

> `optional` **embeddingKinds?**: `Record`\<`string`, [`ProviderEmbeddingKinds`](ProviderEmbeddingKinds.md)\>

Embedding body kinds, by provider.

---

### modelProviderGuess?

> `optional` **modelProviderGuess?**: `Record`\<`string`, `string`[]\>

Case-sensitive model-id patterns guessing a provider, in order.

---

### contextOverflowPatterns?

> `optional` **contextOverflowPatterns?**: `object`[]

Context-overflow error text by provider, checked in order.

#### provider

> **provider**: `string`

#### patterns

> **patterns**: `string`[]

---

### contextOverflowRefit?

> `optional` **contextOverflowRefit?**: `object`

Tokens kept free when refitting max_tokens to a context window.

#### marginTokens

> **marginTokens**: `number`

---

### recover?

> `optional` **recover?**: `Record`\<`string`, [`ProviderRecoverRule`](ProviderRecoverRule.md)[]\>

Structured-output recoveries by provider scope.

---

### fieldRejection?

> `optional` **fieldRejection?**: `Record`\<`string`, [`ProviderFieldRejection`](ProviderFieldRejection.md)\>

Fields stripped and retried once after a rejecting 400, by provider.

---

### bedrockInferenceProfiles?

> `optional` **bedrockInferenceProfiles?**: `object`

Bedrock geography prefix per region (first match), then the fallback prefix.

#### geo

> **geo**: `object`[]

#### fallback

> **fallback**: `string`

---

### id

> **id**: `string`

Provider id, matching the AIProviderName value.

---

### errors?

> `optional` **errors?**: [`ProviderRuleErrors`](ProviderRuleErrors.md)

Error classification.

---

### finishReasons?

> `optional` **finishReasons?**: `Record`\<`string`, [`ProviderFinishReasonMap`](ProviderFinishReasonMap.md)\>

Finish-reason translation tables, by name (one wire can have several).

---

### usage?

> `optional` **usage?**: [`ProviderWireUsage`](ProviderWireUsage.md)

Where this wire reports each token count.

---

### contextWindows?

> `optional` **contextWindows?**: `Record`\<`string`, `Record`\<`string`, `number`\>\>

Context window per provider and model; `_default` is the provider fallback. Key order matters (first prefix match wins).

---

### contextWindowNotes?

> `optional` **contextWindowNotes?**: `Record`\<`string`, `Record`\<`string`, `string`\>\>

Why a context-window entry has its value, by provider and model.

---

### providerAliases?

> `optional` **providerAliases?**: `Record`\<`string`, `string`\>

Normalized provider spelling to the canonical `contextWindows` key.

---

### outputTokenLimits?

> `optional` **outputTokenLimits?**: [`ProviderOutputTokenLimits`](ProviderOutputTokenLimits.md)

Safe output token limits by table and model.

---

### outputTokenLimitNotes?

> `optional` **outputTokenLimitNotes?**: `Record`\<`string`, `string`\>

Why an output token limit has its value, by `TABLE.model`.

---

### modelTokenLimits?

> `optional` **modelTokenLimits?**: `Record`\<`string`, [`ProviderModelTokenLimit`](ProviderModelTokenLimit.md)\>

Input and output token limits for models that state both.

---

### descriptors?

> `optional` **descriptors?**: [`ProviderDescriptorJson`](ProviderDescriptorJson.md)[]

Hand-written provider descriptors (catalog providers come from the catalog).

---

### descriptorNotes?

> `optional` **descriptorNotes?**: `Record`\<`string`, `string`\>

Why the descriptor fields read as they do.

---

### traitLists?

> `optional` **traitLists?**: [`ProviderTraitLists`](ProviderTraitLists.md)

Provider labels kept as lists, so they can name catalog providers too.

---

### modelEnvGroups?

> `optional` **modelEnvGroups?**: [`ProviderModelEnvGroup`](ProviderModelEnvGroup.md)[]

The first matching substring group wins before any variables are read.

---

### retryPolicies?

> `optional` **retryPolicies?**: [`ProviderRetryPolicies`](ProviderRetryPolicies.md)

Retry attempts and backoff per provider.

---

### retryPolicyNotes?

> `optional` **retryPolicyNotes?**: `Record`\<`string`, `string`\>

Why the retry policies read as they do.

---

### credentialChecks?

> `optional` **credentialChecks?**: `Record`\<`string`, `string`\>

Credential validator per provider spelling; "none" skips validation.

---

### usageDialects?

> `optional` **usageDialects?**: `Record`\<`string`, [`ProviderUsageCountDialect`](ProviderUsageCountDialect.md)\>

Named prompt/completion/total layouts, for wires with several (SageMaker).

---

### usageFields?

> `optional` **usageFields?**: [`ProviderUsageFields`](ProviderUsageFields.md)

Where each token count lives in a raw usage object, in priority order.

---

### usageRebase?

> `optional` **usageRebase?**: [`ProviderUsageRebase`](ProviderUsageRebase.md)

When a cache-inclusive input count is rebased onto the uncached part.

---

### toolChoices?

> `optional` **toolChoices?**: `Record`\<`string`, [`ProviderToolChoiceMap`](ProviderToolChoiceMap.md)\>

How this wire spells a tool choice, by name (one wire can have several).

---

### toolNames?

> `optional` **toolNames?**: [`ProviderToolNameRules`](ProviderToolNameRules.md)

Which tool names this wire accepts, and how others are rewritten.

---

### modelFamilies?

> `optional` **modelFamilies?**: `Record`\<`string`, `string`[]\>

Named model-id families: regex sources, any match counts; case-insensitive unless listed in `caseSensitiveFamilies`.

---

### caseSensitiveFamilies?

> `optional` **caseSensitiveFamilies?**: `string`[]

`modelFamilies` names whose patterns match case-sensitively.

---

### modelFamilyNotes?

> `optional` **modelFamilyNotes?**: `Record`\<`string`, `string`\>

Why each model family holds the models it does.

---

### imageLimits?

> `optional` **imageLimits?**: `Record`\<`string`, `number` \| `Record`\<`string`, `number`\>\>

Images per request, by provider; an object gives a limit per model family.

---

### imageLimitDefault?

> `optional` **imageLimitDefault?**: `number`

Images per request for a provider missing from `imageLimits`.

---

### imageLimitNotes?

> `optional` **imageLimitNotes?**: `Record`\<`string`, `string`\>

Why an image limit has its value, by provider.

---

### proxyProviders?

> `optional` **proxyProviders?**: `string`[]

Providers that route to arbitrary models, so an unknown model passes.

---

### visionModels?

> `optional` **visionModels?**: `Record`\<`string`, `string`[]\>

Vision-capable model ids by provider (substring match); an empty list means no vision.

---

### visionModelNotes?

> `optional` **visionModelNotes?**: `Record`\<`string`, `Record`\<`string`, `string`\>\>

Notes on `visionModels`, by provider then model id ("\*" for the provider).

---

### visionFamilies?

> `optional` **visionFamilies?**: `Record`\<`string`, `string`\>

A `modelFamilies` name whose models count as vision-capable, by provider.

---

### modelFamilyLabels?

> `optional` **modelFamilyLabels?**: `object`

A label per model family: the first matching rule wins.

#### rules

> **rules**: [`ProviderModelRule`](ProviderModelRule.md)\<\{ `label`: `string`; \}\>[]

#### default

> **default**: `string`

---

### modelLists?

> `optional` **modelLists?**: `Record`\<`string`, `string`[]\>

Named lists of exact model ids.

---

### modelListNotes?

> `optional` **modelListNotes?**: `Record`\<`string`, `string`\>

Why each model list holds the models it does.

---

### outputTokenCeilings?

> `optional` **outputTokenCeilings?**: `object`

The largest max_tokens per model: the first matching rule wins, else `default`.

#### rules

> **rules**: [`ProviderModelRule`](ProviderModelRule.md)\<\{ `value`: `number`; \}\>[]

#### default

> **default**: `number`

---

### outputTokenCeilingNotes?

> `optional` **outputTokenCeilingNotes?**: `Record`\<`string`, `string`\>

Why the output token ceilings are what they are, by key.

---

### reasoning?

> `optional` **reasoning?**: [`ProviderReasoningRules`](ProviderReasoningRules.md)

Thinking (reasoning) defaults and per-model budgets.

---

### reasoningNotes?

> `optional` **reasoningNotes?**: `Record`\<`string`, `string`\>

Why the reasoning values are what they are, by key.

---

### apiKeyFormats?

> `optional` **apiKeyFormats?**: `Record`\<`string`, `string`\>

API key format (regex source) by provider.

---

### apiKeyLengths?

> `optional` **apiKeyLengths?**: `Record`\<`string`, `number`\>

API key lengths quoted in configuration hints, by name.

---

### oauthTokenFormats?

> `optional` **oauthTokenFormats?**: `Record`\<`string`, `string`\>

OAuth token format (regex source) by token kind.

---

### credentialFormatNotes?

> `optional` **credentialFormatNotes?**: `Record`\<`string`, `string`\>

Notes on the key and token formats, by key.

---

### thinkingLimits?

> `optional` **thinkingLimits?**: [`ProviderThinkingLimits`](ProviderThinkingLimits.md)

Extended-thinking budget limits (Anthropic Messages).

---

### thinkingLimitNotes?

> `optional` **thinkingLimitNotes?**: `Record`\<`string`, `string`\>

Why each thinking limit is what it is, by key.

---

### defaultModel?

> `optional` **defaultModel?**: `string`

The model a provider uses when neither the call nor the environment names one.

---

### defaultModelNote?

> `optional` **defaultModelNote?**: `string`

Why the default model is the one it is.

---

### registryDefaultModel?

> `optional` **registryDefaultModel?**: `string`

The model the provider factory passes when neither the call nor the
environment names one, where it is not the descriptor's `defaultModel`.

---

### registryDefaultModelNote?

> `optional` **registryDefaultModelNote?**: `string`

Why the factory's default differs.

---

### factoryDefaultModel?

> `optional` **factoryDefaultModel?**: `string`

The model `createProvider` passes when neither the call nor the
environment names one, where it is not the registered default.

---

### factoryDefaultModelNote?

> `optional` **factoryDefaultModelNote?**: `string`

Why it differs from the registered default.

---

### providerMaxTokens?

> `optional` **providerMaxTokens?**: `object`

Output-token ceiling per provider and model (limits.json).

#### default

> **default**: `number`

#### providers

> **providers**: `Record`\<`string`, \{ `default`: `number`; `models`: `Record`\<`string`, `number`\>; \}\>

---

### providerMaxTokenNotes?

> `optional` **providerMaxTokenNotes?**: `Record`\<`string`, `string`\>

---

### modelAliases?

> `optional` **modelAliases?**: `Record`\<`string`, `Record`\<`string`, `string`[]\>\>

Model registry aliases by provider and model id (models.json).

---

### manifestAliases?

> `optional` **manifestAliases?**: `Record`\<`string`, `Record`\<`string`, `string`[]\>\>

Manifest aliases that differ from `modelAliases` (models.json).

---

### aliasPrecedence?

> `optional` **aliasPrecedence?**: `Record`\<`string`, `string`\>

Which model wins an alias that two models list.

---

### shorthandAliases?

> `optional` **shorthandAliases?**: `Record`\<`string`, `string`\>

The public `DEFAULT_MODEL_ALIASES` values.

---

### extraAliases?

> `optional` **extraAliases?**: `Record`\<`string`, `string`\>

Aliases no model lists.

---

### modelAliasNotes?

> `optional` **modelAliasNotes?**: `Record`\<`string`, `string`\>

---

### fallbackModel?

> `optional` **fallbackModel?**: `string`

The model a provider falls back to when none is configured.

---

### fallbackModelNote?

> `optional` **fallbackModelNote?**: `string`

Why the fallback model is the one it is.

---

### familyDefaultModels?

> `optional` **familyDefaultModels?**: `Record`\<`string`, `string`\>

Default model per model family the provider serves, such as `claude`.

---

### familyDefaultModelNotes?

> `optional` **familyDefaultModelNotes?**: `Record`\<`string`, `string`\>

Why each family default is the model it is.

---

### errorSignals?

> `optional` **errorSignals?**: `Record`\<`string`, `string`[]\>

Named error-text signals: case-insensitive regex sources, any match counts.

---

### errorSignalNotes?

> `optional` **errorSignalNotes?**: `Record`\<`string`, `string`\>

Why each error signal holds the patterns it does.

---

### requestDefaults?

> `optional` **requestDefaults?**: [`ProviderRequestDefaults`](ProviderRequestDefaults.md)

Request defaults the provider fills in when the caller leaves them out.

---

### requestDefaultNotes?

> `optional` **requestDefaultNotes?**: `Record`\<`string`, `string`\>

Why each request default is what it is, by key.

---

### requestFields?

> `optional` **requestFields?**: [`ProviderRequestFields`](ProviderRequestFields.md)

Wire names of request parameters, by neutral name.

---

### requestFieldRules?

> `optional` **requestFieldRules?**: [`ProviderRequestFieldRules`](ProviderRequestFieldRules.md)

Conditions under which a request parameter is left out.

---

### requestFieldNotes?

> `optional` **requestFieldNotes?**: `Record`\<`string`, `string`\>

Why the request field names read as they do.

---

### toolResults?

> `optional` **toolResults?**: [`ProviderToolResultRules`](ProviderToolResultRules.md)

How a failed tool call is reported back to the model.

---

### contextTexts?

> `optional` **contextTexts?**: [`ProviderContextTexts`](ProviderContextTexts.md)

Fixed texts inserted into the conversation.

---

### finalResultTool?

> `optional` **finalResultTool?**: [`ProviderFinalResultTool`](ProviderFinalResultTool.md)

The internal tool a model calls to return structured output.

---

### finalResultToolNotes?

> `optional` **finalResultToolNotes?**: `Record`\<`string`, `string`\>

Why the final-result tool and its instructions read as they do.
