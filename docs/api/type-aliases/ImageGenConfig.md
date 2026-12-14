[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / ImageGenConfig

# Type Alias: ImageGenConfig

> **ImageGenConfig** = `object`

Configuration for the ImageGenService

## Properties

### enabled

> **enabled**: `boolean`

Whether image generation is enabled

---

### defaultModel

> **defaultModel**: `string`

Default model to use for generation

---

### defaultProvider

> **defaultProvider**: [`ImageGenProvider`](ImageGenProvider.md) \| `string`

Default provider for image generation

---

### defaultRegion?

> `optional` **defaultRegion?**: `string`

Default region for the provider (if applicable)

---

### timeout

> **timeout**: `number`

Timeout for generation requests in milliseconds

---

### defaultTemperature?

> `optional` **defaultTemperature?**: `number`

Default temperature for generation

---

### maxImages?

> `optional` **maxImages?**: `number`

Maximum number of images per request

---

### maxReferenceImages?

> `optional` **maxReferenceImages?**: `number`

Maximum number of reference images allowed

---

### maxReferencePdfs?

> `optional` **maxReferencePdfs?**: `number`

Maximum number of reference PDFs allowed

---

### credentials?

> `optional` **credentials?**: [`NeurolinkCredentials`](NeurolinkCredentials.md)

Provider credentials for every image this service generates
(`credentials.vertex`, `credentials.openai`, `credentials.stability`, ...).
A request's own `credentials` are merged over these, slice by slice. When
neither is set, the credentials of the NeuroLink call the service is
running inside (an image tool call) apply.

---

### strictCredentials?

> `optional` **strictCredentials?**: `boolean`

Strict credentials: never read a provider key from the environment (see
`NeurolinkConstructorConfig.strictCredentials`). Unset, the service is
strict exactly when the NeuroLink call it is running inside is.
