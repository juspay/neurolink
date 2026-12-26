# Provider rules

Provider-specific behaviour, written as data. Each `<provider-id>.json` file is
read by the shared rule engines in this folder instead of being hard-coded in
the provider class.

A file can hold these blocks today. `schema.ts` defines each one; the
types are in `src/lib/types/providerRules.ts`.

- `descriptors`, `traitLists` and `modelEnvGroups` in `descriptors.json`
  describe providers, including exceptions for catalog entries. Use
  `matchesProviderTrait` for literal comparisons. Enable `aliases` or set
  `caseSensitive` to false only where the old caller did so. The existing
  `inProviderTraitList` keeps its alias-aware behavior. `findModelEnvGroup`
  selects the first substring group. The factory owns the decision-only
  guard and environment reads.
- A descriptor's `native` block names a text wire, the `generate` and
  `stream` transports, system placement and host hooks. Call
  `resolveNativeDialect` with the effective model. The first matching
  override replaces the whole route. Vertex uses `claudeRoutedOnVertex`
  here and `claudeId` for schema exclusion. The top-level `wire` remains
  the Chat Completions marker. Reading metadata never starts a request.

- `errors`: error classification, which `errorRules.ts` compiles into the
  matchers `classifyProviderError` runs. The catalog providers in
  `../catalog/` use the same engine.
- `finishReasons`: named tables that translate a wire's finish (stop) reason,
  read through `finishReasons.ts`. A wire shared by several providers has its
  own file: `openai-chat.json` (every OpenAI Chat Completions provider),
  `openai-responses.json` (OpenAI's Responses API), `gemini.json` (Vertex and
  AI Studio), `sagemaker.json`, and `proxy.json` (the proxy's translations into
  the OpenAI, Claude and Gemini vocabularies).
- `usage`: where a wire reports each token count (dotted paths), read through
  `wireUsage.ts`. `splitIncludedPart` is the one formula wires share: a count
  reported inside another (cache reads inside `prompt_tokens`, reasoning
  inside `completion_tokens`) is split out and clamped to its total.
  `openai-chat.json` carries the OpenAI Chat Completions field names and
  `gemini.json` the Gemini ones; `reasoningInOutput` says whether a wire's
  output count already includes its reasoning tokens (OpenAI) or not (Gemini).
- `usageDialects` (in `sagemaker.json`): named prompt/completion/total
  layouts for wires that have several, read through `readUsageCounts`.
- `contextWindows`, `contextWindowNotes` and `providerAliases` (only in
  `limits.json`): each provider's context window per model, the reasons
  behind specific values, and the provider spellings that map onto a table
  key. `src/lib/constants/contextWindows.ts` reads them and adds the catalog
  providers' windows after them. Key order matters: the lookup takes the
  first matching prefix. A model manifest, when one exists, wins over this
  table; `test:provider-rules` names the entries where that happens.
- `usageFields` and `usageRebase` (only in `usage.json`): the field names the
  shared normalizer `extractTokenUsage` (src/lib/utils/tokenUtils.ts) tries,
  in priority order, and when a cache-inclusive input count is rebased.
- `toolChoices`: named tables that spell a NeuroLink tool choice for one wire
  (`"auto"` / `"none"` / `"required"` or `{ type: "tool", toolName }`), read
  through `translateToolChoice` in `toolRules.ts`. `null` sends nothing, and
  `"{toolName}"` in the `tool` template becomes the wire's tool name. Tables
  live in `openai-chat.json`, `anthropic.json` and `sagemaker.json`.
- `toolNames`: the tool names a wire accepts (first characters, allowed
  characters, maximum length), compiled by `compileToolNameRules` into a
  check, a sanitizer and a `_2`, `_3`, … de-duplicator. In
  `openai-chat.json` (64 characters) and `gemini.json` (128).
- `modelFamilies` and `modelFamilyNotes` (only in `model-families.json`):
  named lists of case-insensitive model-id patterns, read through
  `getModelFamilyPatterns` and `inModelFamily`: models that reject sampling
  parameters or a forced tool choice, Claude models with vision, Gemini 3 and
  2.5, and the models that take a thinking config, prompt caching or a capped
  output.
- `modelFamilyLabels`, `modelLists` and `modelListNotes` (only in
  `model-families.json`): the family label per model (first match wins), and
  exact model-id lists read through `getModelList`: image-generation models,
  PDF image-generation models, and the Gemini text models Vertex serves only
  on the global endpoint.
- `reasoning` and `reasoningNotes` (in `gemini.json`): the default thinking
  level and budget, the budget fraction per level, each model's maximum
  budget and accepted `thinkingBudget` range (first match wins), and the
  restricted output-token cap.
- `apiKeyFormats`, `apiKeyLengths`, `oauthTokenFormats` and `credentialFormatNotes` (only in
  `credentials.json`): the regex each provider's API key or OAuth token must
  match, and the key lengths quoted in configuration hints (`apiKeyLengths`),
  read by `src/lib/utils/providerConfig.ts`.
- `thinkingLimits` and `thinkingLimitNotes` (in `anthropic.json`): the
  smallest extended-thinking `budget_tokens` Anthropic accepts and the tokens
  kept free for the answer. The direct Anthropic and Vertex Claude paths clamp
  the budget with them, read through `getThinkingLimits` in
  `thinkingLimits.ts`.
- `defaultModel` and `defaultModelNote` (in `ollama.json` and
  `bedrock.json`): the model a
  provider uses when neither the call nor the environment names one, read
  through `getDefaultModel` in `fallbackModel.ts`.
- `fallbackModel` and `fallbackModelNote` (in `ollama.json`): the model a
  provider suggests when the requested one is not installed, read through
  `getFallbackModel` in `fallbackModel.ts`.
- `modelAliases`, `manifestAliases`, `aliasPrecedence`, `shorthandAliases`
  and `extraAliases` (only in `models.json`): every model the model registry
  lists with its aliases; the aliases of every manifest model without pricing;
  the winner of an alias two models list; a copy of the public
  `DEFAULT_MODEL_ALIASES`; and the aliases no model lists. The registry and
  the manifests read the lists through `modelFacts.ts`.
- `providerMaxTokens` (in `limits.json`): the `max_tokens` ceiling and default
  per provider and model, exported as `PROVIDER_MAX_TOKENS`. A manifest reads
  its model's `maxOutputTokens` from it.
  Loading the registry and the manifests fails when either file lacks an entry
  they read or names a model or provider that does not exist. Which models the
  registry lists, and which carry pricing, is still declared in TypeScript.
- Factory default model: what `createProvider` passes when neither the call
  nor the environment names one (a model variable in the environment wins).
  Take the first of: `factoryDefaultModel` in the provider's rules file
  (`vertex.json`); `registryDefaultModel` there (`openrouter.json`); the
  descriptor's `defaultModel`, or the `defaultModel` of the rules file its
  `defaultModelFrom` names; for a catalog provider,
  `models.registryDefaultModel`, else `models.default`.
  `bedrock`, `openai-compatible`, `lm-studio` and `llamacpp` have an empty
  descriptor `defaultModel`: the factory passes none. Bedrock then uses
  `defaultModel` of `bedrock.json`. The other three ask the server for its
  model list and take the first, and use their chat profile's
  `models.fallbackModelName` when that yields none.
  This is the rule of `createProvider`. `generate()` and `stream()` can name a
  model before they reach it, from NeuroLink's dynamic model configuration
  (`config/models.json`, or `MODEL_CONFIG_URL`).
- `errorSignals` and `errorSignalNotes` (only in `structured-output.json`):
  case-insensitive patterns that recognise a structured-output rejection from
  its message, whichever vendor sent it (tools and JSON schema cannot be
  combined, a schema too complex to enforce, `response_format` unsupported by
  the model). `src/lib/core/modules/structuredOutputPolicy.ts` reads them
  through `matchesErrorSignal` in `errorSignals.ts`.
- `requestDefaults` holds values documented in `requestDefaultNotes`.
  Bedrock reads its temperature and Anthropic reads its timeout settings
  through `getRequestDefault` in `requestDefaults.ts`. The Gemini text
  temperature, Bedrock system prompt and SageMaker `temperature` and `topP`
  are metadata only. Those hosts still use literals, so editing these
  JSON values does not change requests.
- `imageLimits`, `imageLimitDefault`, `proxyProviders`, `providerAliases`,
  `visionModels` and `visionFamilies` (only in `vision.json`): images per
  request, the providers that route to arbitrary models, provider spellings,
  vision-capable model ids (substring match) and which model family counts
  as vision-capable. `src/lib/adapters/providerImageAdapter.ts` reads them
  and puts the catalog's vision models first.
- `transport.json`: each provider's default base URL and how it sends its
  key (`bearer`, or a named `header`, with `clear` for SDK defaults to drop),
  plus the Vertex REST hosts. The Google access token stays code.
- `discovery.json`: the models the health report lists per provider, cache
  lifetimes for discovered values, Anthropic's cache-marker limit, and the
  tool-capable model substrings OpenRouter falls back to.
- `routing.json`: Vertex location env vars and its maxTokens-issue list,
  OpenAI image counts and sizes, Stability URL paths and Bedrock embedding
  body kinds. Which Vertex models take the Anthropic path, and which are
  served from the global location, are families in `model-families.json`,
  as is the client SDK's provider guess (`modelProviderGuess`).
- `recovery.json`: context-overflow error text by provider, the margin used
  when refitting `max_tokens`, which structured-output recovery a provider
  applies to which error signal, the fields NIM strips after a rejecting 400,
  and Bedrock's region-to-geography prefixes. `topicRules.ts` reads all four
  files; the Bedrock retry loop stays code.

To change how a provider classifies an error, edit its JSON file. Then run
`pnpm run test:provider-rules`: it validates every file against `schema.ts`
and checks, against the built package, that each rule a real HTTP response can
reach produces the class and message its file states.

A rule whose message needs logic names a `messageHook`; the provider passes
that function when it calls `classifyWithProviderRules`.
