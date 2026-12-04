[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / DashboardServerSettingClass

# Type Alias: DashboardServerSettingClass

> **DashboardServerSettingClass** = `"live"` \| `"restart"` \| `"read-only"`

When a server setting takes effect: `live` on the next call (the code reads
the variable per request), `restart` after the process restarts (it is read
once, at startup), `read-only` never from the dashboard (a secret or a piece
of infrastructure: only whether it is set is shown).
