[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / WebExtractToolResult

# Type Alias: WebExtractToolResult

> **WebExtractToolResult** = \{ `success`: `true`; `url`: `string`; `finalUrl`: `string`; `structuredData`: `unknown`; `jsonTruncated`: `boolean`; `jsonRepaired`: `boolean`; `fetchedWith`: `string`; `provider?`: `string`; `model?`: `string`; \} \| [`WebToolFailure`](WebToolFailure.md)

## Union Members

### Type Literal

\{ `success`: `true`; `url`: `string`; `finalUrl`: `string`; `structuredData`: `unknown`; `jsonTruncated`: `boolean`; `jsonRepaired`: `boolean`; `fetchedWith`: `string`; `provider?`: `string`; `model?`: `string`; \}

#### success

> **success**: `true`

#### url

> **url**: `string`

#### finalUrl

> **finalUrl**: `string`

#### structuredData

> **structuredData**: `unknown`

#### jsonTruncated

> **jsonTruncated**: `boolean`

The model output hit its cap; `structuredData` may be partial.

#### jsonRepaired

> **jsonRepaired**: `boolean`

The JSON had to be repaired before it parsed.

#### fetchedWith

> **fetchedWith**: `string`

#### provider?

> `optional` **provider?**: `string`

#### model?

> `optional` **model?**: `string`

---

[`WebToolFailure`](WebToolFailure.md)
