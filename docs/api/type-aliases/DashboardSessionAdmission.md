[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / DashboardSessionAdmission

# Type Alias: DashboardSessionAdmission

> **DashboardSessionAdmission** = \{ `state`: `"none"`; \} \| \{ `state`: `"admitted"`; `sessionId`: `string`; `user`: [`DashboardUser`](DashboardUser.md); \} \| \{ `state`: `"disabled"`; `sessionId`: `string`; `user`: [`DashboardUser`](DashboardUser.md); \} \| \{ `state`: `"revoked"`; \}

What a session cookie stands for once it is re-checked against the user's
record: nothing (`none`), a person still admitted, a person an operator
disabled, or a session that no longer holds (the user left the allowlist,
or their record is gone). The last two are revoked when they are found.
