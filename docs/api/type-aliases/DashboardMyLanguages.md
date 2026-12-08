[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / DashboardMyLanguages

# Type Alias: DashboardMyLanguages

> **DashboardMyLanguages** = `object`

`GET /api/dashboard/languages`: the languages the server has learned for the signed-in person.

## Properties

### learned

> **learned**: `string`[]

The learned list, most spoken first; empty until there is enough history.

---

### preferences

> **preferences**: `Record`\<`string`, `number`\>

What their transcriptions are weighted by now (learned first, then the standard order).

---

### stats

> **stats**: [`DashboardLanguageStat`](DashboardLanguageStat.md)[]

Every counted language, including ones below the threshold.
