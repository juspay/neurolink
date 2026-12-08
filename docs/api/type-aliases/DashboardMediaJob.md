[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / DashboardMediaJob

# Type Alias: DashboardMediaJob

> **DashboardMediaJob** = `object`

A generation job as `GET /api/dashboard/media/jobs/:id` reports it.

## Properties

### id

> **id**: `string`

---

### userId

> **userId**: `string`

---

### mode

> **mode**: [`DashboardMediaMode`](DashboardMediaMode.md)

---

### prompt

> **prompt**: `string`

---

### options

> **options**: [`DashboardMediaImageOptions`](DashboardMediaImageOptions.md) \| [`DashboardMediaVideoOptions`](DashboardMediaVideoOptions.md) \| [`DashboardMediaMusicOptions`](DashboardMediaMusicOptions.md) \| [`DashboardMediaAvatarOptions`](DashboardMediaAvatarOptions.md) \| [`DashboardMediaPptOptions`](DashboardMediaPptOptions.md)

---

### status

> **status**: [`DashboardMediaJobStatus`](DashboardMediaJobStatus.md)

---

### progress?

> `optional` **progress?**: `number`

0–100 while running, when the handler reports progress.

---

### provider?

> `optional` **provider?**: `string`

The handler / model that ran, once known.

---

### model?

> `optional` **model?**: `string`

---

### createdAt

> **createdAt**: `string`

---

### startedAt?

> `optional` **startedAt?**: `string`

---

### finishedAt?

> `optional` **finishedAt?**: `string`

---

### latencyMs?

> `optional` **latencyMs?**: `number`

`metadata.latency` / `generationTimeMs`.

---

### error?

> `optional` **error?**: `string`

Why it failed, in the SDK's words.

---

### result?

> `optional` **result?**: [`DashboardMediaResult`](DashboardMediaResult.md)
