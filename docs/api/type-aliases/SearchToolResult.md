[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / SearchToolResult

# Type Alias: SearchToolResult

> **SearchToolResult** = [`SearchResponse`](SearchResponse.md) & `object` \| \{ `success`: `false`; `error`: `string`; `code?`: [`SearchErrorCode`](SearchErrorCode.md); `attempts`: [`SearchAttempt`](SearchAttempt.md)[]; \}

What the `webSearch` and `findSimilar` tools return. Never thrown.
