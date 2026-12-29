[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / STTEndpointConfig

# Type Alias: STTEndpointConfig

> **STTEndpointConfig** = `object`

One OpenAI-compatible `/audio/transcriptions` endpoint registered under a
name of its own, so several self-hosted engines can be told apart — and
used as each other's `fallback` or `secondOpinion`. `model` is the default
`model` field sent to it.

## Properties

### baseURL

> **baseURL**: `string`

---

### apiKey?

> `optional` **apiKey?**: `string`

---

### model?

> `optional` **model?**: `string`

---

### timeoutMs?

> `optional` **timeoutMs?**: `number`

---

### priorLanguageForm?

> `optional` **priorLanguageForm?**: `string`

How this server takes a language prior in its `language` field, as a
template with `{lang}` (the IndicConformer wrapper: `"auto-{lang}"`).
Unset, no prior is ever sent: a server that does not understand one
would refuse the request.

---

### lidModel?

> `optional` **lidModel?**: `string`

A model name this server runs in language-identification-only mode (see `STTHandler.languageProbeModel`).

---

### vocabularyPrompt?

> `optional` **vocabularyPrompt?**: `boolean`

Whether the dictionary terms travel to this server as a "Names and
terms used: …" prompt. Whisper biases on it; Qwen3-ASR and most others
ignore it and some echo it back on a pause. Default `true`; set `false`
for a server that echoes it.

---

### languagePreferences?

> `optional` **languagePreferences?**: `boolean`

Whether this server weighs language identification by the speaker's
likely languages, sent as a `preferences` form field
(`en:1,hi:1,kn:0.8`). Unset, the field is never sent: a server that
does not know it might refuse the request.

---

### maxConcurrent?

> `optional` **maxConcurrent?**: `number`

At most this many requests in flight to this server at once, across
whole-file and live transcription, with live passes let through before
file work. Set it to how many requests the engine really serves at once.
Above `1`, file work never takes the last slot, so a live pass does not
wait behind whole files. The limit belongs to the server, not to the
caller: it is kept per base URL for the whole process, shared by every
endpoint name and every `NeuroLink` instance that points there, and when
several values are given for one base URL the lowest holds. Unset: no
limit of its own (a limit another endpoint set for the same base URL
still applies).

---

### timeoutExcludesQueue?

> `optional` **timeoutExcludesQueue?**: `boolean`

With a concurrency limit: start `timeoutMs` when the request is sent
rather than when it joins the queue, so waiting behind other requests
never fails it. A cancelled request still leaves the queue at once.
Default `false`: the wait counts.

---

### skipDigitalSilence?

> `optional` **skipDigitalSilence?**: `boolean`

Answer a 16-bit PCM WAV whose samples are all exactly zero (a muted
microphone, a device that delivered nothing) with an empty transcript
instead of sending it: some self-hosted engines never answer one and
hold the request until its timeout. Real microphone audio is never all
zeros. Default `false`.
