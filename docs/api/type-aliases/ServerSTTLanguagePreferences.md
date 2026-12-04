[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / ServerSTTLanguagePreferences

# Type Alias: ServerSTTLanguagePreferences

> **ServerSTTLanguagePreferences** = `object`

Weighs language identification by the speaker's likely languages. `resolve`
runs once per request and must answer quickly (it is given 300 ms, then the
request goes without); `observe` sees each final and must not throw. Both
fail open: a rejection or a throw leaves the transcription as it would be
without them.

## Properties

### resolve

> **resolve**: (`request`) => `Promise`\<[`ServerSTTPreferenceDecision`](ServerSTTPreferenceDecision.md) \| `undefined`\>

#### Parameters

##### request

[`ServerSTTPreferenceRequest`](ServerSTTPreferenceRequest.md)

#### Returns

`Promise`\<[`ServerSTTPreferenceDecision`](ServerSTTPreferenceDecision.md) \| `undefined`\>

---

### observe?

> `optional` **observe?**: (`request`, `final`) => `void`

#### Parameters

##### request

[`ServerSTTPreferenceRequest`](ServerSTTPreferenceRequest.md)

##### final

[`ServerSTTLanguageObservation`](ServerSTTLanguageObservation.md)

#### Returns

`void`
