[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / STTInstanceConfig

# Type Alias: STTInstanceConfig

> **STTInstanceConfig** = `object`

Speech-to-text defaults for one `NeuroLink` instance (`new NeuroLink({ stt
})`): every setting that otherwise comes from a `NEUROLINK_STT_*` variable,
so a host serving several tenants can give each instance its own without
touching `process.env`. Precedence for every field: the option on the
`transcribe()` / `transcribeStream()` call, then this block, then the
environment. Credentials, base URLs and named endpoints are not here: they
travel in `credentials.stt` (constructor and per call), which already wins
over the environment.

## Properties

### provider?

> `optional` **provider?**: `string`

Provider for a call that names none: a shipped name or alias, a
`credentials.stt.endpoints` / `NEUROLINK_STT_ENDPOINTS` endpoint, or a
registered handler. Wins over `NEUROLINK_STT_PROVIDER`. An unknown name
fails the call the way an unknown per-call `provider` does.

---

### model?

> `optional` **model?**: `string`

Model for a call that names neither a provider nor a model. Wins over
`NEUROLINK_STT_MODEL`, and like it never follows a per-call `provider`:
a call that picks its own engine gets only the model it names.

---

### language?

> `optional` **language?**: `string`

Language for a call that names none. Wins over `NEUROLINK_STT_LANGUAGE`.

---

### rewrite?

> `optional` **rewrite?**: `object`

Text provider and model of the correction rewrite when the call's
`correction.rewrite` names none. Wins over
`NEUROLINK_STT_REWRITE_PROVIDER` / `NEUROLINK_STT_REWRITE_MODEL`.

#### provider?

> `optional` **provider?**: `string`

#### model?

> `optional` **model?**: `string`

---

### output?

> `optional` **output?**: `object`

Text provider and model of output rendering when the call's `output`
names none. Wins over `NEUROLINK_STT_OUTPUT_PROVIDER` /
`NEUROLINK_STT_OUTPUT_MODEL`; a field neither sets falls back to the
rewrite's (`rewrite` above, then its variables).

#### provider?

> `optional` **provider?**: `string`

#### model?

> `optional` **model?**: `string`

---

### wholeTranscript?

> `optional` **wholeTranscript?**: `boolean`

Default of `correction.wholeTranscript`. Wins over `NEUROLINK_STT_CORRECT_WHOLE`.

---

### vad?

> `optional` **vad?**: [`STTVadOptions`](STTVadOptions.md)

Defaults of `streaming.vad`, merged field by field under the call's.
`vad.engine` wins over `NEUROLINK_STT_VAD`.

---

### fallback?

> `optional` **fallback?**: [`STTFallbackOptions`](STTFallbackOptions.md)

The fallback engine for a call that sets no `fallback` of its own. There
is no environment name for this: without it, a fallback is per call only.
A call's `fallback` replaces this whole object.
