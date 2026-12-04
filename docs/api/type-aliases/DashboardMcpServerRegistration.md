[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / DashboardMcpServerRegistration

# Type Alias: DashboardMcpServerRegistration

> **DashboardMcpServerRegistration** = `object`

`POST /api/mcp/servers` body: a server to register from the dashboard or any API client.

## Properties

### name

> **name**: `string`

---

### transport

> **transport**: `"stdio"` \| `"sse"` \| `"websocket"` \| `"http"`

---

### description?

> `optional` **description?**: `string`

---

### command?

> `optional` **command?**: `string`

---

### args?

> `optional` **args?**: `string`[]

---

### env?

> `optional` **env?**: `Record`\<`string`, `string`\>

---

### url?

> `optional` **url?**: `string`

---

### headers?

> `optional` **headers?**: `Record`\<`string`, `string`\>

---

### timeout?

> `optional` **timeout?**: `number`
