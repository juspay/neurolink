[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / TranscribeDeps

# Type Alias: TranscribeDeps

> **TranscribeDeps** = [`STTCorrectionDeps`](STTCorrectionDeps.md) & `object`

Everything the transcribe orchestration (batch and stream) needs from the
SDK, bound by `NeuroLink` so the orchestration modules stay testable.

## Type Declaration

### transcribe

> **transcribe**: (`audio`, `provider`, `options`, `context?`) => `Promise`\<[`STTResult`](STTResult.md)\>

`STTProcessor.transcribe` with the request's credentials already applied.

#### Parameters

##### audio

`Buffer`

##### provider

`string`

##### options

[`STTOptions`](STTOptions.md)

##### context?

[`STTCallContext`](STTCallContext.md)

#### Returns

`Promise`\<[`STTResult`](STTResult.md)\>

### resolveProvider

> **resolveProvider**: (`name?`) => `string`

Resolves `undefined`, `""` or an alias to a registered provider name, or throws a typed error.

#### Parameters

##### name?

`string`

#### Returns

`string`

### getHandler

> **getHandler**: (`name`) => [`STTHandler`](STTHandler.md) \| `undefined`

#### Parameters

##### name

`string`

#### Returns

[`STTHandler`](STTHandler.md) \| `undefined`

### attachmentPolicy?

> `optional` **attachmentPolicy?**: [`AttachmentPolicy`](AttachmentPolicy.md)

Attachment policy applied when `audio` is a path or URL. The
environment-derived default applies when absent.

### defaults?

> `optional` **defaults?**: `Pick`\<[`STTInstanceConfig`](STTInstanceConfig.md), `"wholeTranscript"`\>

Instance defaults that cannot be folded into the call's options without
changing what they mean (a `correction` object switches correction on).

### release?

> `optional` **release?**: () => `Promise`\<`void`\>

Disposes the handlers `getHandler` built for this request.

#### Returns

`Promise`\<`void`\>

### missingCredentials?

> `optional` **missingCredentials?**: `Set`\<[`STTCredentialSkippedPass`](STTCredentialSkippedPass.md)\>

Filled as the call runs: the passes skipped for missing credentials.
