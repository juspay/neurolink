[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / ServerSTTPreferenceDecision

# Type Alias: ServerSTTPreferenceDecision

> **ServerSTTPreferenceDecision** = `object`

The preferences one request is transcribed with.

## Properties

### preferences

> **preferences**: `Record`\<`string`, `number`\>

Code → weight in (0, 1]; see `STTOptions.languagePreferences`.

---

### shadow

> **shadow**: `boolean`

Engines report what the preferences would choose and answer as without them.
