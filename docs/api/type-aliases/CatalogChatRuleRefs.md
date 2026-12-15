[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / CatalogChatRuleRefs

# Type Alias: CatalogChatRuleRefs

> **CatalogChatRuleRefs** = `object`

Rule file ids. Provider-scoped tables use the profile id as their row key.

## Properties

### transport

> **transport**: `"transport"`

---

### routing?

> `optional` **routing?**: `"routing"`

---

### families?

> `optional` **families?**: `"model-families"`

---

### request

> **request**: `"openai-chat"`

---

### exclusions?

> `optional` **exclusions?**: `"model-families"`

---

### reasoning?

> `optional` **reasoning?**: `"openai-chat"`

Chat reasoning token accounting lives in openai-chat. NIM injection is a hook.

---

### structured?

> `optional` **structured?**: `"structured-output"`

---

### limits?

> `optional` **limits?**: `"limits"`

---

### decode

> **decode**: `"openai-chat"`

---

### errors

> **errors**: [`CatalogChatId`](CatalogChatId.md)

---

### recover?

> `optional` **recover?**: `"recovery"`

---

### discovery?

> `optional` **discovery?**: `"discovery"`
