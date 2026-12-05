[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / DashboardAgentInput

# Type Alias: DashboardAgentInput

> **DashboardAgentInput** = `object`

## Properties

### name

> **name**: `string`

---

### description?

> `optional` **description?**: `string`

---

### systemPrompt

> **systemPrompt**: `string`

---

### provider

> **provider**: `string`

---

### model?

> `optional` **model?**: `string`

---

### temperature?

> `optional` **temperature?**: `number`

---

### tools

> **tools**: `string`[]

Built-in / custom tool names the agent may call.

---

### mcpServers

> **mcpServers**: `string`[]

Names of registered external MCP servers.

---

### skills

> **skills**: `string`[]

---

### collections

> **collections**: `string`[]

Knowledge collection ids attached as a `search_knowledge_base` tool.

---

### hitl

> **hitl**: `boolean`

Require human approval before tool execution.
