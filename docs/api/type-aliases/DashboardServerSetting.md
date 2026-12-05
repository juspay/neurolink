[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / DashboardServerSetting

# Type Alias: DashboardServerSetting

> **DashboardServerSetting** = `object`

One setting as the operator's page shows it. Values are environment text; `null` is unset.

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

Facts worth knowing before changing it.

---

### class

> **class**: [`DashboardServerSettingClass`](DashboardServerSettingClass.md)

---

### kind

> **kind**: [`DashboardServerSettingKind`](DashboardServerSettingKind.md)

---

### value

> **value**: `string` \| `null`

What the running process uses. Always `null` for a `read-only` setting: its value never leaves the server.

---

### set

> **set**: `boolean`

Whether the variable has a value in the running process (the only fact a `read-only` setting reports).

---

### source

> **source**: [`DashboardServerSettingSource`](DashboardServerSettingSource.md)

---

### serverDefault

> **serverDefault**: `string` \| `null`

The value the process started with, before any override: what "Reset to server default" restores.

---

### unsetMeans

> **unsetMeans**: `string`

What an unset value means.

---

### pending?

> `optional` **pending?**: `string` \| `null`

A `restart` setting whose saved value differs from the running one: the value after the next restart.

---

### restartRequired

> **restartRequired**: `boolean`

---

### allowed?

> `optional` **allowed?**: `string`[]

The values the server accepts, when it is a closed set.

---

### min?

> `optional` **min?**: `number`

---

### max?

> `optional` **max?**: `number`

---

### providerKey?

> `optional` **providerKey?**: `string`

For a `model`: the setting that names its provider.

---

### modelKey?

> `optional` **modelKey?**: `string`

For a `writer`: the setting that names its model.

---

### editable

> **editable**: `boolean`

---

### notEditableReason?

> `optional` **notEditableReason?**: `string`

Why an otherwise editable setting cannot be changed here.

---

### lastChange?

> `optional` **lastChange?**: [`DashboardServerSettingChange`](DashboardServerSettingChange.md)
