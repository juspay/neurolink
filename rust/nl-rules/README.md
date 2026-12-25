# nl-rules

Reads NeuroLink's provider facts from the JSON files under `src/lib/providers/`
and gives the answers the TypeScript code gives from them. Nothing here is
published or loaded by the npm package.

```rust
let rules = nl_rules::Rules::load_dir("src/lib/providers")?;
// or, built with the `embed` feature: nl_rules::Rules::embedded()?

let connection = rules.connect("groq", &request)?; // URL, key, model, headers
let body = rules.chat_body("groq", &chat)?; // the request on the wire
let error = rules.classify_error(&connection, &failure, now_ms)?;
let decision = nl_rules::retry_decision(&failure, attempt, now_ms);
```

The environment is passed in. The crate never reads the process environment,
and it makes no network calls.

## Model names, defaults and token limits

- A model the caller names is read as an alias, as `createProvider` reads it:
  `connect` and `chat_body` send `gpt-4o` for `gpt4o` on `openai`.
  `model_alias` answers the same question alone. A model id, an unknown name
  and another provider's alias are sent as given.
- A model from the environment is never rewritten. A body for
  `Connection::model` therefore sets `ChatRequest::model_resolved`.
- With no model named, `connect` takes the model variables of the descriptor,
  then `registryDefaultModel` or `defaultModel`. `lm-studio`, `llamacpp` and
  `openai-compatible` have no factory default and keep the chat profile's.
- `chat_body` needs a model. It does not read the environment.
- With no `max_tokens`, a provider with a row in `limits.json`
  `providerMaxTokens` sends that ceiling, and a larger one is cut to it.
  `max_tokens_resolved` turns this off, for a limit only the caller can know.

## Rules of the reader

- Every struct refuses a field it does not know, and a quirk or policy refuses
  a value it does not know, as does a text field TypeScript limits to a set of
  strings. The error names the file and the field.
- A lookup that depends on a TypeScript hook returns
  `hook: <name>, not supported`. One that depends on data held in TypeScript
  code returns `held in TypeScript code: <what>, not supported`.
- An unknown hook name blocks its provider's connection, request body, error
  class and tool support lookups. Lookups that no hook can change still answer.
- The rules files and chat profiles must all be there, with at least one
  catalog entry, or the load fails. A missing catalog entry is an unknown
  provider.
- Names that are properties of a JavaScript object (`__proto__`,
  `constructor`, `toString` and the like) are refused as provider or model
  names.

## Where the facts are

Paths are under `src/lib/providers/`. "Data" means the JSON alone decides the
answer. "Engine" names the TypeScript function the crate reproduces.

### Chat completions providers

| Fact                                                                                       | File                                                       | TypeScript reader                                    | Kind                                                                                  |
| ------------------------------------------------------------------------------------------ | ---------------------------------------------------------- | ---------------------------------------------------- | ------------------------------------------------------------------------------------- |
| Names and aliases                                                                          | `rules/descriptors.json`, `catalog/*.json`                 | `findBuiltInDescriptor`                              | data                                                                                  |
| Env variable names, default model, tool support, setup URL                                 | the same                                                   | `PROVIDER_DESCRIPTORS`                               | data                                                                                  |
| Key, base URL and templates                                                                | `catalog/*.json` `wire`                                    | `resolveOpenAICompatConfig`                          | data                                                                                  |
| Key, base URL, placeholders, URL normalising                                               | `catalog/chat/*.json` `credentials`                        | `resolveProfile`                                     | data; placeholder keys are in the engine; `azure.endpoint` hook                       |
| Default base URL, auth header shape                                                        | `rules/transport.json`                                     | `getDefaultBaseURL`, `authHeaders`                   | data                                                                                  |
| Model when none is named                                                                   | `catalog/*.json` `models`                                  | provider registry, `createProvider`                  | data                                                                                  |
| Request field names                                                                        | `rules/openai-chat.json` `requestFields`                   | `toWireParams`, `buildBody`                          | data                                                                                  |
| Field quirks (budget field, stream options, string content, format downgrade, tool choice) | `catalog/*.json` `quirks`, `catalog/chat/*.json` `request` | `ConfiguredOpenAICompatProvider`                     | data; `nvidia-nim.extraBody` hook                                                     |
| Model aliases                                                                              | `rules/models.json`                                        | `resolveProviderModelAlias`                          | data; the merge order is in the engine                                                |
| Token ceiling per provider and model                                                       | `rules/limits.json` `providerMaxTokens`                    | `getSafeMaxTokens`                                   | data; unlisted Bedrock ids are refused                                                |
| Sampling rules                                                                             | `rules/model-families.json`                                | `resolveSamplingParams`                              | data                                                                                  |
| Error classes and messages                                                                 | `catalog/*.json` `errorRules`, `rules/<id>.json` `errors`  | `classifyProviderError`, `classifyWithProviderRules` | data plus the shared default rules in the engine; `litellm.modelAccessDenied` hook    |
| Retry-After and the retry decision                                                         | none                                                       | `parseRetryAfterMs`, `withProviderRetry`             | engine                                                                                |
| Retry policy tables                                                                        | `rules/retry.json`                                         | `RetryUtils.getProviderRetryConfig`                  | data                                                                                  |
| Finish reasons                                                                             | `rules/openai-chat.json` `finishReasons`                   | `translateFinishReason`                              | data                                                                                  |
| Usage mapping                                                                              | `rules/openai-chat.json` `usage`                           | the chat turn loop                                   | data plus the engine's bounds                                                         |
| Tool choice, tool names                                                                    | `rules/openai-chat.json`                                   | `translateToolChoice`, `compileToolNameRules`        | data                                                                                  |
| Request timeouts                                                                           | `catalog/*.json`, `rules/descriptors.json` `timeouts`      | `getTimeout`                                         | data                                                                                  |
| Tool support per model                                                                     | `catalog/*.json`                                           | `supportsTools`                                      | data; `openrouter.modelCapabilities` hook; some profiles ask TypeScript's model table |
| Catalog model list, output ceilings                                                        | `catalog/*.json` `models`                                  | `getCatalogOutputCeiling`, `getSafeMaxTokens`        | data                                                                                  |

Profile hooks that change none of these answers: `cohere.embeddings`,
`litellm.embeddings`, `ollama.embeddings`, `openai.embeddings`,
`openai.imageGeneration` and `litellm.modelInfoToLimits` (a limit the server
reports at run time).

### Native providers' rules files

| Fact                                     | File                                  | TypeScript reader                           | In the crate                                                                             |
| ---------------------------------------- | ------------------------------------- | ------------------------------------------- | ---------------------------------------------------------------------------------------- |
| Error rules                              | `rules/<id>.json` `errors`            | `classifyWithProviderRules`                 | `classify_with_rules_file`; `vertex.*` message hooks are refused when their rule matches |
| Finish reasons, tool choices, tool names | `rules/<id>.json`                     | the same engines                            | yes                                                                                      |
| Usage dialects and field paths           | `rules/<id>.json`, `rules/usage.json` | `readUsageCounts`, `extractTokenUsage`      | yes                                                                                      |
| Claude output ceilings                   | `rules/anthropic.json`                | `resolveClaudeMaxTokens`                    | yes                                                                                      |
| Output token tables                      | `rules/limits.json`                   | `TokenUtils.getProviderTokenLimit`          | yes, except Bedrock inference profile ids                                                |
| Static context windows                   | `rules/limits.json`, catalog          | `MODEL_CONTEXT_WINDOWS`                     | tables only, not `getContextWindowSize`                                                  |
| Model families                           | `rules/model-families.json`           | `inModelFamily`, `hasRestrictedOutputLimit` | yes                                                                                      |

### Read but not answered yet

These load and are checked for unknown fields, with no lookup in the crate:
request fields, defaults and tool results of the native wires, thinking and
reasoning budgets, `recovery.json` (context overflow, field rejection, Bedrock
inference profiles), `routing.json`, `discovery.json`, `vision` settings,
`credentials.json` key formats, `structured-output.json`, model family labels,
model environment groups, `manifestAliases`, `factoryDefaultModel` and the
default models of native providers, and the `decide`, `decisionLimits` and
`native` blocks. Probe records (`evidence`) are not read.

## Not reproduced

- **Unlisted Bedrock model ids.** TypeScript reduces an inference profile id,
  an ARN or an alias to a listed one in code, so `safe_max_tokens` refuses an
  unlisted id of `bedrock`, and so does `provider_token_limit`.
- **A ceiling a server advertises at run time**, as a LiteLLM proxy does on
  `/model/info`. TypeScript then uses it instead of `providerMaxTokens`; the
  crate cannot know it. A caller that does sets `max_tokens` and
  `max_tokens_resolved`.
- **A negative, fractional or non-numeric `max_tokens`** cannot be passed: the
  crate takes a whole number. `chat_body` refuses zero and more than 128,000,
  as TypeScript's validation does.
- **An `error.message` array holding `null`, or an item whose `msg` is not
  text**: TypeScript throws a `TypeError` reading it, so `from_http` refuses.
- **A whole number a JavaScript number cannot hold** (most above 2^53) is
  refused in the files at load, in a request body, and as a token limit that
  would be sent back as given.
- **An aborted call** (`AbortError`, or a message saying so) is never retried,
  and `classify_error` refuses it: TypeScript hands it back unclassified. Only
  the deepest cause is read, so an abort in the middle of a chain of causes is
  not seen.
- **A tool name cut inside a surrogate pair**: `ToolNames::unique` counts
  UTF-16 units as TypeScript does, and refuses that cut.
- **Half a surrogate pair** cannot be held in Rust text. Where an error body
  holds one, or TypeScript cuts a message or URL inside a pair, the crate holds
  U+FFFD there.
- **A request without a model**: `connect` picks one, or TypeScript asks the
  server for its models.
- **A blank model name** (nothing left after JavaScript's `trim()`) is no
  name: `connect` returns an empty model and `chat_body` refuses.
- **`sampling_params` asked as `openai`**, where it would keep a value: some
  TypeScript model registry rows drop both on a flag no JSON file holds. A
  chat completions request is not asked that way.
- **Usage counts that are not numbers**, and negative output or total counts:
  TypeScript coerces them, so the crate refuses them.
- **Long text against a pattern that backtracks** (over 32 KiB,
  `MAX_BACKTRACKING_TEXT`) is refused, so classifying a very long error message
  can fail. TypeScript has no cap.
- **Tool schemas and JSON schemas** are rewritten in TypeScript code.
  `chat_body` refuses them with `rewrite needed: TypeScript hook <name>` unless
  the caller sets `wire_schemas` to say they are already in wire form.
- **Retry hints**: plain numbers, durations, HTTP-date and ISO 8601 with a zone
  are read. Other text holding a digit is refused as unparsed, because
  JavaScript's `Date.parse` may read it.
- **Error codes**: the TypeScript error classes carry none, so neither does
  `ClassifiedError`.
- The default error rules, the retry decision, the usage bounds, URL redaction
  and placeholder keys are TypeScript code, reproduced here in Rust. The parity
  comparison is what keeps them equal.

### Still only in TypeScript

These are refused until the fact is data or the code is ported (paths under
`src/lib/`):

| Refused                 | Source                                                                       |
| ----------------------- | ---------------------------------------------------------------------------- |
| Tool schema rewrite     | `utils/schemaConversion.ts` (`normalizeWireToolSchema`)                      |
| Response format         | `providers/openaiChatCompletionsClient.ts` (`v3ResponseFormatToOpenAI`)      |
| Azure endpoint and key  | `providers/catalog/chat/hooks/azureEndpoint.ts` (the `azure.endpoint` hook)  |
| NVIDIA NIM extra fields | `providers/catalog/chat/resolveProfile.ts` (the `nvidia-nim.extraBody` hook) |
| LiteLLM access errors   | `providers/catalog/chat/resolveProfile.ts` (`litellm.modelAccessDenied`)     |
| Bedrock id reduction    | `constants/bedrockIdentifiers.ts` (`bedrockModelIdForLookup`)                |
| Tools over `/responses` | `providers/catalog/chat/requestPolicies.ts` (`profileResponsesURL`)          |

## Patterns

The files' patterns are JavaScript regular expressions. `pattern.rs` rewrites
each for Rust: ASCII `\d`, `\w` and `\b`, JavaScript's white space list for
`\s`, its line terminators for `.`, its case folding for `i`, and UTF-16
counting of the text for characters outside the Basic Multilingual Plane. A
pattern that itself names such a character, U+E000 or U+E001 is refused at
load. Patterns without
lookaround run on `regex` in linear time; the rest run on `fancy-regex`.

A construct outside this list fails the load. A search with lookaround that
passes 100 million backtracking steps returns `RulesError::PatternLimit`. Those
limits count steps, not time, hence the 32 KiB cap above.

Error bodies are parsed by `json.rs` as `JSON.parse` parses them: lone
surrogates (held as U+FFFD), `1e400`, any depth of nesting, and the byte order
marks Node's `Response.text()` drops. A body that is not UTF-8 is the caller's
to decode as `fetch` does.

## Checking parity

`cargo test` compares the recorded sample, `tests/sample.json`: some of every
operation and every provider. A change to the JSON files or to the TypeScript
behaviour means recording it again. The full comparison:

```sh
pnpm exec tsx rust/nl-rules/parity/generate.ts \
  /tmp/nl-rules-expected.json rust/nl-rules/tests/sample.json
pnpm exec prettier --write rust/nl-rules/tests/sample.json
cd rust/nl-rules
NL_RULES_PARITY=/tmp/nl-rules-expected.json \
  cargo test --release --all-features -- --nocapture
```

The script asks the TypeScript code, from `src/`, because the rule readers are
not exported from the built package. It builds providers through the provider
registry and captures requests at `fetch`. The test compares every answer,
prints the refusals by reason, and fails on any difference. A second test
changes one rule in a temporary copy of the files and checks that the
comparison reports it. An answer JSON cannot hold, such as `NaN`, is recorded
by name so that it equals nothing, and text with half a surrogate pair is
recorded as its UTF-16 units. The number of refusals in the sample is pinned by
operation in `tests/parity.rs`. `NL_RULES_PARITY` set to an empty or missing file, or to
one with no answers, fails. CI's advisory `rust-crates` job runs `cargo test`,
so it compares the recorded sample; the script and the full comparison are run
by hand. So is `cargo test --locked --test growth -- --ignored`, on an idle
machine: it times text a file, header, body or model name controls, and eight
times the input may not take much more than eight times as long.

The recorded answers come from Node 26 (Unicode 17.0). A few letters have case
pairs only in newer Unicode, and the crate leaves those unequal as Node does
(`canonical` in `src/pattern.rs`). When Node gains them, recording again reports
the difference; `cargo test` alone does not.
