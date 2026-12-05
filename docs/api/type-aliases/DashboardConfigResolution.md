[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / DashboardConfigResolution

# Type Alias: DashboardConfigResolution

> **DashboardConfigResolution** = `object`

What `resolveDashboardConfig()` returns: the config when the feature is on, and every problem found.

## Properties

### enabled

> **enabled**: `boolean`

`NEUROLINK_DASHBOARD` / `--dashboard` asked for the dashboard.

---

### config

> **config**: [`DashboardConfig`](DashboardConfig.md) \| `null`

`null` when the dashboard is off; otherwise the best config the environment allows, errors included.

---

### errors

> **errors**: [`DashboardConfigError`](DashboardConfigError.md)[]

Non-empty means the server must not start with the dashboard on.

---

### warnings

> **warnings**: `string`[]

Things worth printing that do not stop the server.
