[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / DashboardAppReleaseCheck

# Type Alias: DashboardAppReleaseCheck

> **DashboardAppReleaseCheck** = \{ `ok`: `true`; `path`: `string`; `release`: [`DashboardAppRelease`](DashboardAppRelease.md); \} \| \{ `ok`: `false`; `release`: [`DashboardAppRelease`](DashboardAppRelease.md); \}

A release checked against its file: servable with its path, or not, with the reason in `release`.
