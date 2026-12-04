[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / DashboardModelDiscoveryTarget

# Type Alias: DashboardModelDiscoveryTarget

> **DashboardModelDiscoveryTarget** = `object`

Where the dashboard's model listing asks: a base URL and the key a call would send. Server-side only.

## Properties

### style

> **style**: `"openai"` \| `"ollama"` \| `"anthropic"` \| `"google"`

Which listing wire: OpenAI `/models`, Ollama `/api/tags`, Anthropic `/v1/models`, Google `/v1beta/models`.

---

### baseURL

> **baseURL**: `string`

---

### apiKey?

> `optional` **apiKey?**: `string`

---

### userSupplied

> **userSupplied**: `boolean`

The base URL came from the user (their key or endpoint): checked before each request.
