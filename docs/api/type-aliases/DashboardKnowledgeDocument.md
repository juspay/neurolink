[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / DashboardKnowledgeDocument

# Type Alias: DashboardKnowledgeDocument

> **DashboardKnowledgeDocument** = `object`

One ingested file; `chunks` is what the chunker produced for it.

## Properties

### id

> **id**: `string`

---

### name

> **name**: `string`

---

### mimeType

> **mimeType**: `string`

---

### size

> **size**: `number`

Bytes as uploaded.

---

### chunks

> **chunks**: `number`

---

### status

> **status**: [`DashboardKnowledgeDocumentStatus`](DashboardKnowledgeDocumentStatus.md)

---

### error?

> `optional` **error?**: `string`

Why ingestion failed, when it did.

---

### uploadedAt

> **uploadedAt**: `string`
