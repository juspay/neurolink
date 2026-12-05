[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / DashboardWorkflowKindInfo

# Type Alias: DashboardWorkflowKindInfo

> **DashboardWorkflowKindInfo** = `object`

A row of `GET /api/dashboard/workflows/kinds`.

## Properties

### id

> **id**: [`DashboardWorkflowKind`](DashboardWorkflowKind.md)

---

### name

> **name**: `string`

---

### sdkType

> **sdkType**: `"ensemble"` \| `"chain"` \| `"adaptive"`

The `WorkflowConfig.type` the kind compiles to.

---

### description

> **description**: `string`

One paragraph, from docs/features/workflow-engine.md.

---

### minModels

> **minModels**: `number`

How many candidate models the kind needs.

---

### judges

> **judges**: `"none"` \| `"single"` \| `"multi"`

`single`: one judge; `multi`: two or more; `none`: first success wins (fallback).

---

### prebuilt

> **prebuilt**: `string`[]

Prebuilt registry ids of this shape, e.g. `consensus-3`, `fast-fallback`.
