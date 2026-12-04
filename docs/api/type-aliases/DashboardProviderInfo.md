[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / DashboardProviderInfo

# Type Alias: DashboardProviderInfo

> **DashboardProviderInfo** = `object`

## Properties

### id

> **id**: `string`

---

### name

> **name**: `string`

---

### kinds

> **kinds**: [`DashboardInferenceKind`](DashboardInferenceKind.md)[]

---

### configured

> **configured**: `boolean`

---

### health

> **health**: [`DashboardProviderHealth`](DashboardProviderHealth.md)

---

### note?

> `optional` **note?**: `string`

One line a person can act on, e.g. "429 RESOURCE_EXHAUSTED · 3 min ago" or "no key".

---

### defaultModel?

> `optional` **defaultModel?**: `string`

---

### models

> **models**: `string`[]

---

### ownKey

> **ownKey**: `boolean`

True when the signed-in user has stored an own key for this provider.

---

### origin?

> `optional` **origin?**: [`DashboardProviderOrigin`](DashboardProviderOrigin.md)

Which group a picker lists it under: `"server"` when the house
environment really sets it up, `"yours"` when the user's own key or
endpoint does (an own key wins at call time). Absent when unconfigured.

---

### custom?

> `optional` **custom?**: `boolean`

A custom OpenAI-compatible endpoint the user saved; its id is `custom:<slug>`.

---

### acceptsBaseURL?

> `optional` **acceptsBaseURL?**: `boolean`

The provider takes a base URL (a gateway, a local runtime, an OpenAI-compatible endpoint).

---

### keyless?

> `optional` **keyless?**: `boolean`

The provider runs with no key (a local runtime, LiteLLM): an own entry for
it needs a base URL and may leave the key out. Absent: the key is required.

---

### baseURL?

> `optional` **baseURL?**: `string`

A custom endpoint's base URL, as saved (never carries a key).

---

### available?

> `optional` **available?**: `boolean`

`false` when a recent call or listing showed the provider cannot serve
this user right now (a spent budget, a refused key, a failed listing);
`unavailableReason` says why. Absent when nothing is known yet: the
catalog never probes, the models route does.

---

### unavailableReason?

> `optional` **unavailableReason?**: `string`
