[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / DashboardConfigOverrides

# Type Alias: DashboardConfigOverrides

> **DashboardConfigOverrides** = `object`

Facts about the server start that the environment alone cannot tell `resolveDashboardConfig()`.

## Properties

### enabled?

> `optional` **enabled?**: `boolean`

`--dashboard` was passed; same as `NEUROLINK_DASHBOARD=1`.

---

### staticDir?

> `optional` **staticDir?**: `string`

`--dashboard-dir`; wins over `NEUROLINK_DASHBOARD_STATIC_DIR`.

---

### host?

> `optional` **host?**: `string`

The host the server binds; decides what may be relaxed on loopback.

---

### port?

> `optional` **port?**: `number`

The port the server binds; completes the default public URL on loopback.

---

### allowUnauthenticated?

> `optional` **allowUnauthenticated?**: `boolean`

`--allow-unauthenticated`: on loopback, permits a missing Google client (dev-login).
