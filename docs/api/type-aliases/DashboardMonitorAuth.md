[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / DashboardMonitorAuth

# Type Alias: DashboardMonitorAuth

> **DashboardMonitorAuth** = `object`

## Properties

### revocations24h

> **revocations24h**: `object`[]

Grants ended in the last 24 hours, by why.

#### reason

> **reason**: `string`

#### user

> **user**: `string`

#### at

> **at**: `string`

---

### signIns24h

> **signIns24h**: `number`

---

### refreshRecovered24h

> **refreshRecovered24h**: `number`

Refreshes whose answer the app never got, reissued instead of signing it out, in the last 24 hours.
