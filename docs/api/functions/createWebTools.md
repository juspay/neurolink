[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / createWebTools

# Function: createWebTools()

> **createWebTools**(`config?`): [`WebToolsMap`](../type-aliases/WebToolsMap.md)

Create the web toolkit. Returns a map for `neurolink.registerTools(...)`;
each tool's `execute` can also be called directly.

## Parameters

### config?

[`WebToolsConfig`](../type-aliases/WebToolsConfig.md) = `{}`

## Returns

[`WebToolsMap`](../type-aliases/WebToolsMap.md)

## Example

```typescript
const neurolink = new NeuroLink();
neurolink.registerTools(createWebTools({ fallback: ["jina"] }));
```
