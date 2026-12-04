[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / DashboardKnowledgeUploadRequest

# Type Alias: DashboardKnowledgeUploadRequest

> **DashboardKnowledgeUploadRequest** = `object`

`POST /api/dashboard/knowledge/collections/:id/documents` body — files plus `IngestOptions` overrides.

## Properties

### files

> **files**: [`DashboardKnowledgeUploadFile`](DashboardKnowledgeUploadFile.md)[]

---

### strategy?

> `optional` **strategy?**: [`DashboardKnowledgeStrategy`](DashboardKnowledgeStrategy.md)

`IngestOptions.strategy` / `chunkSize` / `chunkOverlap`; the collection's own when omitted.

---

### chunkSize?

> `optional` **chunkSize?**: `number`

---

### chunkOverlap?

> `optional` **chunkOverlap?**: `number`
