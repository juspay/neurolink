[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / DashboardServerSettings

# Type Alias: DashboardServerSettings

> **DashboardServerSettings** = `object`

`GET /api/dashboard/admin/server/settings`.

## Properties

### settings

> **settings**: [`DashboardServerSetting`](DashboardServerSetting.md)[]

---

### restartRequired

> **restartRequired**: `boolean`

Some `restart` setting has a saved value the running process does not use yet.

---

### restart

> **restart**: `object`

Whether `POST restart` can bring the process back (it runs under a supervisor that restarts it).

#### supported

> **supported**: `boolean`

#### reason?

> `optional` **reason?**: `string`

---

### startedAt

> **startedAt**: `string`

When this process started.
