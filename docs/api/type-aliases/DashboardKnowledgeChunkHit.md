[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / DashboardKnowledgeChunkHit

# Type Alias: DashboardKnowledgeChunkHit

> **DashboardKnowledgeChunkHit** = `object`

One retrieved chunk: `RAGResponse.sources[n]` joined with its `ChunkMetadata`.

## Properties

### id

> **id**: `string`

---

### text

> **text**: `string`

---

### score

> **score**: `number`

Similarity in 0–1 as the store reports it (cosine, or the fused/reranked score).

---

### documentId

> **documentId**: `string`

---

### source?

> `optional` **source?**: `string`

`ChunkMetadata.source` — the file name.

---

### chunkIndex

> **chunkIndex**: `number`

---

### header?

> `optional` **header?**: `string`

`ChunkMetadata.header` for markdown/html chunks.
