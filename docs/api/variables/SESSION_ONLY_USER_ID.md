[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / SESSION_ONLY_USER_ID

# Variable: SESSION_ONLY_USER_ID

> `const` **SESSION_ONLY_USER_ID**: `"session-only"` = `"session-only"`

The user id a session created without a `userId` is stored under. It is
refused as a caller's user id (`describeRedisIdProblem`), so no user can name
the sessions stored under it.
