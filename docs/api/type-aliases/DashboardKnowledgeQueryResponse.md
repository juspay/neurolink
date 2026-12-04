[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / DashboardKnowledgeQueryResponse

# Type Alias: DashboardKnowledgeQueryResponse

> **DashboardKnowledgeQueryResponse** = `object`

`RAGResponse` for a retrieval-only query (`generate: false`), with `metadata` flattened.

## Properties

### hits

> **hits**: [`DashboardKnowledgeChunkHit`](DashboardKnowledgeChunkHit.md)[]

---

### queryTime

> **queryTime**: `number`

`metadata.queryTime` in milliseconds.

---

### retrievalMethod

> **retrievalMethod**: `string`

`metadata.retrievalMethod`: `vector`, `hybrid` or `graph`.

---

### chunksRetrieved

> **chunksRetrieved**: `number`

---

### reranked

> **reranked**: `boolean`
