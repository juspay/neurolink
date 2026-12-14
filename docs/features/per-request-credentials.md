---
title: "Per-Request Credentials"
description: Pass provider API keys per NeuroLink instance or per generate/stream call for multi-tenant AI applications
keywords: [credentials, api-key, multi-tenant, byok, per-request]
---

# Per-Request Credentials

> **Status**: Stable | **Availability**: SDK only

## Overview

NeuroLink allows provider credentials to be supplied at two levels below the environment-variable default: on the `NeuroLink` constructor (instance level) and on individual `generate()` / `stream()` calls (per-call level). Credentials are resolved in the following order of precedence:

```
per-call credentials  >  instance credentials  >  environment variables
```

This enables multi-tenant architectures where different users or tenants supply their own provider API keys (bring-your-own-key, BYOK), without requiring separate NeuroLink instances per user or touching the process environment.

Typical use cases:

- **Multi-tenant SaaS** — each API request carries the calling user's provider key; no shared key leakage between tenants
- **BYOK products** — end users paste their OpenAI / Anthropic keys in settings; you forward them to NeuroLink per call
- **Testing and CI** — inject credentials programmatically without setting environment variables
- **Provider switching** — override only the active provider's credentials while leaving others to fall through to env vars

## Quick Start

```typescript
import { NeuroLink } from "@juspay/neurolink";

// Instance-level default: all calls from this instance use these credentials
const neurolink = new NeuroLink({
  credentials: {
    openai: { apiKey: "sk-instance-key" },
  },
});

// Per-call override: this single call uses a different key
const result = await neurolink.generate({
  input: { text: "Summarize this document" },
  provider: "openai",
  credentials: {
    openai: { apiKey: "sk-tenant-key" },
  },
});
```

## Instance-Level vs Per-Call

### Instance-Level Credentials

Set `credentials` in the `NeuroLink` constructor. These apply as the default for every `generate()` and `stream()` call made on that instance. Useful when serving a single tenant or when you have a known key for the duration of the instance lifecycle.

```typescript
const neurolink = new NeuroLink({
  credentials: {
    anthropic: { apiKey: "sk-ant-..." },
    openai: { apiKey: "sk-..." },
  },
});
```

### Per-Call Credentials

Set `credentials` directly on `generate()` or `stream()`. These override the instance-level credentials for that single call only. Only the providers you explicitly set are overridden — others continue falling through to instance credentials and then environment variables.

```typescript
const result = await neurolink.generate({
  input: { text: "Hello" },
  provider: "anthropic",
  credentials: {
    anthropic: { apiKey: "sk-ant-user-specific-key" },
    // openai left unset — falls through to instance or env var
  },
});
```

### Precedence Rules

| Level       | Scope                 | Set on                                                                              |
| ----------- | --------------------- | ----------------------------------------------------------------------------------- |
| Per-call    | Single request only   | `generate({ credentials })`, `stream({ credentials })` or `decide({ credentials })` |
| Instance    | All calls on instance | `new NeuroLink({ credentials })`                                                    |
| Environment | Process-wide fallback | `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, …                                            |

With [`strictCredentials`](#strict-credentials) the environment level is removed.

Unset providers at any level fall through to the next. You never need to repeat a credential at the per-call level if the instance default is correct.

## Strict Credentials

By default a provider whose credentials are not supplied falls back to the host's environment. A multi-tenant host that must never lend its own keys to a tenant sets `strictCredentials`:

```typescript
const neurolink = new NeuroLink({ strictCredentials: true });

// Fails with a MISSING_CREDENTIAL error before any request is made,
// even though the host has OPENAI_API_KEY set.
await neurolink.generate({ input: { text: "Hello" }, provider: "openai" });

// Uses exactly the supplied key.
await neurolink.generate({
  input: { text: "Hello" },
  provider: "openai",
  credentials: { openai: { apiKey: tenantKey } },
});
```

In strict mode:

- A provider key, secret or token is never read from `process.env`, and `~/.neurolink/anthropic-credentials.json` is neither read nor rewritten on a token refresh. The cloud SDKs' own default chains (AWS shared config and instance metadata, Google application-default credentials) are not used either: Bedrock and SageMaker need `accessKeyId` + `secretAccessKey`, Vertex needs `apiKey`, `serviceAccountKey` or `clientEmail` + `privateKey` + `projectId`.
- A base URL or endpoint that decides where a key is sent (`OPENAI_BASE_URL`, `ANTHROPIC_BASE_URL`, `<PROVIDER>_BASE_URL`, `AZURE_OPENAI_ENDPOINT`, a Cloudflare account id, a SageMaker endpoint) is not read from the environment: it comes from the credential slice, else the vendor default. A local runtime or keyless gateway (Ollama, LM Studio, llama.cpp, LiteLLM) needs `baseURL` in its slice.
- Settings that are not credentials still come from the environment: model names, regions, timeouts and feature flags.
- Automatic provider selection (`provider: "auto"`, `getBestProvider()`, `hasProviderEnvVars()`, provider health, the default `decide` provider, `FALLBACK_PROVIDER`) considers only providers whose credentials were supplied.
- Helpers the SDK creates for a call (worker instances, isolated agents and delegates, the memory condenser, title and summary generation, evaluation and workflow judges) use the caller's credentials and are strict too. A `NeuroLink` instance constructed inside a strict call inherits both unless it sets `strictCredentials` itself.
- Vertex video generation and video analysis authenticate with the host's Google credentials and take none per call, so they are unavailable in strict mode. The built-in web fetchers and the Kling and Runway video handlers take a key only through their own options.
- Speech-to-text follows the same rule. `transcribe()` and `transcribeStream()` take an engine's key and base URL only from `credentials.stt`, the endpoints named in `NEUROLINK_STT_ENDPOINTS` are not read, and the rewrite, decision and output passes of the call run on the credentials given to it. The built-in local engine needs no credentials and stays available. Audio attached to `generate()` is transcribed with the call's own `credentials.stt` or by the local engine, never with the host's key.
- `ProviderHealthChecker.checkProviderHealth(name, { credentials, strictCredentials })` answers for a tenant outside any call: with `strictCredentials` it reports whether those credentials configure the provider, reads nothing from the environment, probes nothing and caches nothing.

The error is a `NeuroLinkError` with `code: "MISSING_CREDENTIAL"`; its message and `context` name the provider and the credential field (`credentials.openai.apiKey`), never a value. `isMissingCredentialError(error)` (exported from the package) recognises it through wrapping errors.

## Provider Credential Reference

All fields are optional — omit any field you want to fall through to a lower-precedence level.

| Provider             | Key                 | Fields                                                                                                        |
| -------------------- | ------------------- | ------------------------------------------------------------------------------------------------------------- |
| OpenAI               | `openai`            | `apiKey`, `baseURL`                                                                                           |
| Anthropic            | `anthropic`         | `apiKey`, `oauthToken`, `baseURL`                                                                             |
| Google AI Studio     | `googleAiStudio`    | `apiKey`, `baseURL`                                                                                           |
| Google Vertex AI     | `vertex`            | `projectId`, `location`, `apiKey` (Express Mode), `serviceAccountKey`, `clientEmail`, `privateKey`, `baseURL` |
| Amazon Bedrock       | `bedrock`           | `accessKeyId`, `secretAccessKey`, `sessionToken`, `region`                                                    |
| Amazon SageMaker     | `sagemaker`         | `accessKeyId`, `secretAccessKey`, `sessionToken`, `region`, `endpoint`                                        |
| Azure OpenAI         | `azure`             | `apiKey`, `endpoint`, `resourceName`, `deploymentName`, `apiVersion`                                          |
| Mistral              | `mistral`           | `apiKey`                                                                                                      |
| Hugging Face         | `huggingFace`       | `apiKey`, `baseURL`                                                                                           |
| OpenRouter           | `openrouter`        | `apiKey`, `baseURL`                                                                                           |
| LiteLLM              | `litellm`           | `apiKey`, `baseURL`                                                                                           |
| OpenAI-Compatible    | `openaiCompatible`  | `apiKey`, `baseURL`                                                                                           |
| Cerebras             | `cerebras`          | `apiKey`, `baseURL`                                                                                           |
| SambaNova            | `sambanova`         | `apiKey`, `baseURL`                                                                                           |
| Ollama               | `ollama`            | `baseURL`                                                                                                     |
| TypeSafe (Jev)       | `typesafe`          | `apiKey`, `baseURL`, `transport`, `gatewayApiKey`, `gatewayURL`                                               |
| Laya                 | `laya`              | `apiKey`, `baseURL` (required: Laya has no built-in endpoint)                                                 |
| XOR                  | `xor`               | `apiKey`, `baseURL` (required: XOR has no built-in endpoint; calls `<base>/v1/decisions`)                     |
| Perplexity Decisions | `perplexityDecider` | `apiKey`, `baseURL` (optional: defaults to `https://api.perplexity.ai`; calls `<base>/v1/decisions`)          |
| Cloudflare Clef      | `cloudflareClef`    | `apiKey`, `accountId`, `baseURL` (optional: defaults to `https://api.cloudflare.com/client/v4`)               |
| SubQ                 | `subq`              | `apiKey`, `baseURL` (optional: defaults to `https://api.subq.ai`; calls `<base>/v1/systemone`)                |
| OpenAI Decisions     | `openaiDecisions`   | `apiKey`, `baseURL` (optional: defaults to `https://api.openai.com`; calls `<base>/v1/decisions`)             |
| ScaleDown            | `scaledown`         | `apiKey`, `baseURL` (optional: defaults to `https://api.scaledown.xyz`; calls `<base>/v1/scaledown`)          |

Cloudflare Clef needs both `apiKey` and `accountId`; the account id is part of the route (`<base>/accounts/<accountId>/ai/run/@cf/cloudflare/<model>`), so a token alone does not configure it. `credentials.cloudflare` is the Workers AI text provider's slice and does **not** configure `decide`: the two providers read the same `CLOUDFLARE_API_KEY` and `CLOUDFLARE_ACCOUNT_ID` variables but take their own credentials; see [One token, two providers](../getting-started/providers/cloudflare-clef.md#one-token-two-providers).

`credentials.openai` is the chat provider's slice and does **not** configure `decide`; OpenAI Decisions reads its own, `credentials.openaiDecisions`. The two providers read the same `OPENAI_API_KEY` variable from the environment, so an ambient key set for chat does configure `decide` as the default provider when none ahead of it is configured, unless `OPENAI_BASE_URL`, `OPENAI_API_BASE` or `credentials.openai.baseURL` names a host other than `https://api.openai.com` (then it is taken to be a gateway's; a `credentials.openaiDecisions` key or base URL, or `OPENAI_DECISIONS_BASE_URL`, lifts that), and `credentials.openai` does not; see [One key, two providers](../getting-started/providers/openai-decisions.md#one-key-two-providers).

ScaleDown reads its own slice, `credentials.scaledown`, and its key is shared with no text provider: `SCALEDOWN_API_KEY` is read by nothing else. The key travels in an `x-api-key` header, never as a Bearer token. It is the last decision provider in the order, so a key set here does not become the default while any earlier provider is configured; see [When NeuroLink uses it](../getting-started/providers/scaledown.md#when-neurolink-uses-it).

### Media credentials

Speech, realtime voice, music and avatar providers read their own slices, in the same way speech-to-text reads `credentials.stt`. A chat slice does not configure them: `credentials.openai` is not `credentials.tts.openai`.

| Feature        | Slice                  | Keys                                                                                               |
| -------------- | ---------------------- | -------------------------------------------------------------------------------------------------- |
| Text-to-speech | `credentials.tts`      | `openai`, `elevenlabs`, `azure` (`apiKey`, `region`), `fishAudio`, `sixtydb`, `cartesia`, `google` |
| Realtime voice | `credentials.realtime` | `openai`, `gemini` (`baseURL` is the WebSocket endpoint)                                           |
| Music          | `credentials.music`    | `beatoven`, `elevenlabs`, `lyria`, `replicate`                                                     |
| Avatar         | `credentials.avatar`   | `did`, `heygen`, `replicate`                                                                       |
| Image          | provider slices        | `stability`, `ideogram`, `recraft`, `replicate`, and the chat providers that generate images       |

They apply from the constructor and per call (`generate({ tts, credentials })`, `stream({ tts, credentials })`), and the static processors take them as a trailing argument (`TTSProcessor.synthesize`, `RealtimeProcessor.connect`, `MusicProcessor.generate`, `AvatarProcessor.generate`) or through `ImageGenConfig.credentials` / `ImageGenOptions.credentials`. Music and avatar fall back to the top-level `credentials.replicate` when their own `replicate` key is absent. A per-call entry such as `tts.openai` replaces the instance's `tts.openai` whole, so it carries its own `baseURL` when it needs one. A static processor called outside a `NeuroLink` call is made strict with `runWithCredentialPolicy({ strict: true, credentials }, fn)`.

Under strict credentials, `generate({ tts })` without a speech slice keeps its usual degraded result (text, no audio, `ttsMetadata.error.code === "MISSING_CREDENTIAL"`) and sends nothing; the static processors throw.

Workflows take the same credentials: `generate({ workflow, credentials })` reaches every ensemble model, the judge and the conditioner, and `runWorkflow` / `runWorkflowWithStreaming` accept `credentials` and `strictCredentials` options.

The full type definition is `NeurolinkCredentials` in `src/lib/types/providers.ts`.

## SDK Examples

### OpenAI

```typescript
const neurolink = new NeuroLink();

const result = await neurolink.generate({
  input: { text: "Explain quantum entanglement" },
  provider: "openai",
  model: "gpt-4o",
  credentials: {
    openai: { apiKey: "sk-tenant-abc123" },
  },
});
```

Custom base URL for OpenAI-compatible proxies:

```typescript
credentials: {
  openai: { apiKey: "sk-...", baseURL: "https://my-proxy.example.com/v1" },
}
```

### Anthropic

```typescript
const result = await neurolink.generate({
  input: { text: "Write a haiku" },
  provider: "anthropic",
  credentials: {
    anthropic: { apiKey: "sk-ant-api03-..." },
  },
});
```

OAuth token (Anthropic Claude subscription):

```typescript
credentials: {
  anthropic: { oauthToken: "eyJ..." },
}
```

A gateway or proxy in front of Anthropic (`baseURL` wins over `ANTHROPIC_BASE_URL`, with or without a trailing `/v1`; a gateway that does its own auth accepts any `apiKey`):

```typescript
credentials: {
  anthropic: { apiKey: "any-key-the-gateway-accepts", baseURL: "https://claude-gw.example.com" },
}
```

### Vertex AI — Express Mode

Express Mode uses a simple API key instead of service-account credentials, making it suitable for per-request BYOK flows:

```typescript
const result = await neurolink.generate({
  input: { text: "Summarize this" },
  provider: "vertex",
  model: "gemini-2.5-pro",
  credentials: {
    vertex: {
      apiKey: "AIza...", // Express Mode key
      projectId: "my-project",
      location: "us-central1",
    },
  },
});
```

Full service-account credentials (server-side only — keep private keys out of client code):

```typescript
credentials: {
  vertex: {
    projectId: "my-project",
    location: "us-central1",
    serviceAccountKey: JSON.stringify(serviceAccountJson),
    // OR inline fields:
    // clientEmail: "sa@project.iam.gserviceaccount.com",
    // privateKey: "-----BEGIN RSA PRIVATE KEY-----\n...",
  },
}
```

### Amazon Bedrock

```typescript
const result = await neurolink.generate({
  input: { text: "Draft a press release" },
  provider: "bedrock",
  model: "anthropic.claude-3-5-sonnet-20241022-v2:0",
  credentials: {
    bedrock: {
      accessKeyId: "AKIA...",
      secretAccessKey: "wJalrXUt...",
      region: "us-east-1",
      // sessionToken: "AQoDYXdz..." // for temporary STS credentials
    },
  },
});
```

### Azure OpenAI

```typescript
const result = await neurolink.generate({
  input: { text: "Translate to French" },
  provider: "azure",
  credentials: {
    azure: {
      apiKey: "az-key-...",
      // Wins over resourceName and AZURE_OPENAI_ENDPOINT. Needs apiKey.
      endpoint: "https://my-azure-resource.openai.azure.com",
      // Without endpoint, the endpoint is
      // https://<resourceName>.openai.azure.com (wins over
      // AZURE_OPENAI_ENDPOINT).
      resourceName: "my-azure-resource",
      deploymentName: "gpt-4o",
      apiVersion: "2024-02-01",
    },
  },
});
```

The endpoint and resource name only ever carry the key passed with them.
An `endpoint` without `apiKey` is refused. A `resourceName` without `apiKey`
is ignored, so the call uses `AZURE_OPENAI_ENDPOINT` and its key, as before
(under `strictCredentials` it is refused). Earlier releases accepted
`resourceName` but never read it; a call that passes it together with
`apiKey` now goes to that resource instead of `AZURE_OPENAI_ENDPOINT`.

### Streaming with Credentials

`credentials` works identically on `stream()`. Note that `neurolink.stream()`
returns a `StreamResult` wrapper — iterate over its `.stream` property:

```typescript
const result = await neurolink.stream({
  input: { text: "Tell me a story" },
  provider: "openai",
  credentials: {
    openai: { apiKey: "sk-tenant-xyz" },
  },
});

for await (const chunk of result.stream) {
  if ("content" in chunk && chunk.content) {
    process.stdout.write(chunk.content);
  }
}
```

### Multi-Tenant Request Handler

A typical pattern for a multi-tenant API endpoint. Note the provider-name →
credential-key mapping: the registered provider names (`google-ai`,
`openai-compatible`, `huggingface`) differ from their `NeurolinkCredentials`
slot keys (`googleAiStudio`, `openaiCompatible`, `huggingFace`), so map
explicitly to avoid runtime surprises.

```typescript
import { NeuroLink, type NeurolinkCredentials } from "@juspay/neurolink";

// Maps registered provider names to their NeurolinkCredentials slot keys.
// Most providers are 1:1; only the three camelCase ones need translation.
const PROVIDER_TO_CRED_KEY = {
  openai: "openai",
  anthropic: "anthropic",
  "google-ai": "googleAiStudio",
  vertex: "vertex",
  bedrock: "bedrock",
  sagemaker: "sagemaker",
  azure: "azure",
  mistral: "mistral",
  huggingface: "huggingFace",
  openrouter: "openrouter",
  litellm: "litellm",
  "openai-compatible": "openaiCompatible",
  ollama: "ollama",
} as const satisfies Record<string, keyof NeurolinkCredentials>;

// Single shared instance — no keys baked in
const neurolink = new NeuroLink();

async function handleAIRequest(req: Request) {
  const { prompt, provider, tenantApiKey } = await req.json();
  const credKey =
    PROVIDER_TO_CRED_KEY[provider as keyof typeof PROVIDER_TO_CRED_KEY];
  if (!credKey) {
    return Response.json(
      { error: `Unknown provider: ${provider}` },
      { status: 400 },
    );
  }

  const result = await neurolink.generate({
    input: { text: prompt },
    provider,
    credentials: {
      // This example uses { apiKey: tenantApiKey } which works for API-key providers.
      [credKey]: { apiKey: tenantApiKey },
    } as NeurolinkCredentials,
  });

  return Response.json({ text: result.content });
}
```

> **Note:** This example assumes API-key authentication. Providers like Bedrock
> (which use `accessKeyId`/`secretAccessKey`) and Ollama (which use `baseURL`)
> require different credential shapes — see the [Provider Credential Reference](#provider-credential-reference) above.

## Limitations

1. **CLI does not support `--credentials`** — passing API keys as CLI flags would expose them in shell history, process lists, and log aggregators. Use environment variables for CLI usage instead.

2. **No credential rotation within a streaming call** — credentials are resolved once when `generate()` or `stream()` is called; you cannot swap keys mid-stream.

3. **No built-in secret storage** — NeuroLink passes credentials directly to the underlying provider SDK. Key storage, rotation, and encryption are the caller's responsibility. Consider integrating with a secrets manager (AWS Secrets Manager, HashiCorp Vault, Passetto) before injecting credentials into calls.

4. **Ollama accepts only `baseURL`** — Ollama does not use API keys; only the endpoint URL can be overridden.

5. **Unrecognised fields are silently ignored** — each provider only reads the fields documented in the reference table above. Passing extra fields has no effect.

6. **Internal fallback switches providers** — When a provider call fails and NeuroLink's internal fallback activates (selecting a different provider), the per-request credentials scoped to the original provider do not apply to the fallback provider. The fallback provider resolves credentials from its own instance-level or environment-variable sources. If you need strict per-call credential control and want to prevent fallback provider switches, set `disableInternalFallback: true` on the stream/generate call.

## Key Files

| File                                    | Purpose                                                                    |
| --------------------------------------- | -------------------------------------------------------------------------- |
| `src/lib/types/providers.ts`            | `NeurolinkCredentials` type definition                                     |
| `src/lib/types/configTypes.ts`          | `NeurolinkConstructorConfig.credentials` field                             |
| `src/lib/types/generateTypes.ts`        | `GenerateOptions.credentials` + `TextGenerationOptions.credentials` fields |
| `src/lib/types/streamTypes.ts`          | `StreamOptions.credentials` field                                          |
| `src/lib/factories/providerFactory.ts`  | Per-provider credential slice extraction                                   |
| `src/lib/factories/providerRegistry.ts` | Provider factory registrations                                             |
| `src/lib/neurolink.ts`                  | `resolveCredentials()` merge helper + `generate()`/`stream()` threading    |

## See Also

- [Authentication Providers](/docs/features/authentication-providers) -- token validation, RBAC, and session management for your own API endpoints
- [Observability Guide](/docs/features/observability) -- tracing generate/stream calls. Credentials are passed only to the underlying provider SDK, not captured in NeuroLink span attributes; if you attach custom span enrichment, avoid logging the `credentials` field.
- [SDK API Reference](/docs/sdk/api-reference) -- complete SDK reference
