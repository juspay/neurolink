[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / STTLanguagePreferences

# Type Alias: STTLanguagePreferences

> **STTLanguagePreferences** = `Readonly`\<`Record`\<`string`, `number`\>\>

The speaker's likely languages, language code → weight in (0, 1]
(`{ en: 1, hi: 1, kn: 0.8 }`). They raise a language's odds and never
forbid one (see `STTOptions.languagePreferences`).
