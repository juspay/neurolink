[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / ServerDashboardLanguagePreferences

# Type Alias: ServerDashboardLanguagePreferences

> **ServerDashboardLanguagePreferences** = [`ServerSTTLanguagePreferences`](ServerSTTLanguagePreferences.md) & `object`

The dashboard's language-preference hook, plus the read behind `GET /api/dashboard/languages`.

## Type Declaration

### myLanguages

> **myLanguages**: (`userId`) => `Promise`\<[`DashboardMyLanguages`](DashboardMyLanguages.md)\>

#### Parameters

##### userId

`string`

#### Returns

`Promise`\<[`DashboardMyLanguages`](DashboardMyLanguages.md)\>
