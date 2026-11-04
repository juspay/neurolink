[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / BrowserPoolConfig

# Type Alias: BrowserPoolConfig

> **BrowserPoolConfig** = `object`

Options of a browser session pool.

## Properties

### maxSessions?

> `optional` **maxSessions?**: `number`

Open sessions allowed at once. Default 4.

---

### sessionIdleTimeoutMs?

> `optional` **sessionIdleTimeoutMs?**: `number`

Close a session unused for this long. Default 300000 (5 min); 0 = never.
