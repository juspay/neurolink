[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / SearchResponse

# Type Alias: SearchResponse

> **SearchResponse** = `object`

A normalized search response.

## Properties

### provider

> **provider**: `string`

---

### query

> **query**: `string`

---

### type

> **type**: [`SearchType`](SearchType.md)

---

### results

> **results**: [`SearchResultItem`](SearchResultItem.md)[]

---

### raw?

> `optional` **raw?**: `unknown`

The vendor's raw response body, only when `includeRaw` was set.

---

### costUnits?

> `optional` **costUnits?**: `number`

---

### costUnit?

> `optional` **costUnit?**: [`SearchCostUnit`](SearchCostUnit.md)
