[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / DashboardServerSettingDefinition

# Type Alias: DashboardServerSettingDefinition

> **DashboardServerSettingDefinition** = `object`

What the server knows about one allowlisted setting (not sent as is; see `DashboardServerSetting`).

## Properties

### key

> **key**: `string`

---

### label

> **label**: `string`

---

### group

> **group**: [`DashboardServerSettingGroup`](DashboardServerSettingGroup.md)

---

### description

> **description**: `string`

---

### help?

> `optional` **help?**: `string`

---

### class

> **class**: [`DashboardServerSettingClass`](DashboardServerSettingClass.md)

---

### kind

> **kind**: [`DashboardServerSettingKind`](DashboardServerSettingKind.md)

---

### unsetMeans

> **unsetMeans**: `string`

---

### allowed?

> `optional` **allowed?**: readonly `string`[]

---

### min?

> `optional` **min?**: `number`

---

### max?

> `optional` **max?**: `number`

---

### providerKey?

> `optional` **providerKey?**: `string`

---

### modelKey?

> `optional` **modelKey?**: `string`

---

### allowsNone?

> `optional` **allowsNone?**: `boolean`

`writer` / `engine`: whether `none` (off) is accepted.
