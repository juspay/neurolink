[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / RefreshResult

# Type Alias: RefreshResult

> **RefreshResult** = `object`

## Properties

### success

> **success**: `boolean`

---

### rejectedGrant?

> `optional` **rejectedGrant?**: `string`

Explicit grant rejection from the token endpoint, never inferred from status alone.

---

### notPersisted?

> `optional` **notPersisted?**: `boolean`

Rotation lost its write race or the store could not confirm the update.

---

### error?

> `optional` **error?**: `string`

---

### status?

> `optional` **status?**: `number`
