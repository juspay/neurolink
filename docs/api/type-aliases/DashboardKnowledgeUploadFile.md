[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / DashboardKnowledgeUploadFile

# Type Alias: DashboardKnowledgeUploadFile

> **DashboardKnowledgeUploadFile** = `object`

One file of `POST /api/dashboard/knowledge/collections/:id/documents`, read in the browser: text
documents as `text`, binaries (PDF) as `base64`. The route takes JSON rather than multipart so every
dashboard call shares the one envelope and the dev mock can serve it.

## Properties

### name

> **name**: `string`

---

### mimeType

> **mimeType**: `string`

---

### size

> **size**: `number`

---

### encoding

> **encoding**: `"text"` \| `"base64"`

---

### content

> **content**: `string`
