[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / DashboardKnowledgeQueryRequest

# Type Alias: DashboardKnowledgeQueryRequest

> **DashboardKnowledgeQueryRequest** = `object`

`POST /api/dashboard/knowledge/collections/:id/query` body — `QueryOptions` without generation.

## Properties

### query

> **query**: `string`

---

### topK?

> `optional` **topK?**: `number`

`QueryOptions.topK`; SDK default 5.

---

### hybrid?

> `optional` **hybrid?**: `boolean`

`QueryOptions.hybrid` — vector + BM25 with reciprocal rank fusion.

---

### rerank?

> `optional` **rerank?**: `boolean`

`QueryOptions.rerank`, with the collection's reranker.

---

### graph?

> `optional` **graph?**: `boolean`

`QueryOptions.graph` — Graph RAG expansion.
