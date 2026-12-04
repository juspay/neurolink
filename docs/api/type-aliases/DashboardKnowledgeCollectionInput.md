[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / DashboardKnowledgeCollectionInput

# Type Alias: DashboardKnowledgeCollectionInput

> **DashboardKnowledgeCollectionInput** = `object`

`POST /api/dashboard/knowledge/collections` body — the `RAGConfig` fields a collection is built with.

## Properties

### name

> **name**: `string`

---

### description?

> `optional` **description?**: `string`

---

### strategy

> **strategy**: [`DashboardKnowledgeStrategy`](DashboardKnowledgeStrategy.md)

`RAGConfig.strategy`; the server default is `recursive`.

---

### chunkSize

> **chunkSize**: `number`

`RAGConfig.chunkSize`, in characters (tokens for `token`); SDK default 1000.

---

### chunkOverlap

> **chunkOverlap**: `number`

`RAGConfig.chunkOverlap`, in characters; SDK default 200.

---

### embeddingProvider?

> `optional` **embeddingProvider?**: `string`

`RAGConfig.embeddingProvider` / `embeddingModel`; the server's default embedding model when omitted.

---

### embeddingModel?

> `optional` **embeddingModel?**: `string`
