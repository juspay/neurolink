[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / BrowserToolsConfig

# Type Alias: BrowserToolsConfig

> **BrowserToolsConfig** = [`BrowserPoolConfig`](BrowserPoolConfig.md) & `object`

Configuration of `createBrowserTools` / `createBrowserToolkit`.

## Type Declaration

### provider?

> `optional` **provider?**: `string` \| [`BrowserProviderConfig`](BrowserProviderConfig.md)

Provider name or full config. Default "playwright-local".

### allowPrivateNetwork?

> `optional` **allowPrivateNetwork?**: `boolean`

Allow navigation and sub-requests to private/loopback hosts. Default false.

### allowEvaluate?

> `optional` **allowEvaluate?**: `boolean`

Register `browserEvaluate`. Default false.

### allowInspectStyles?

> `optional` **allowInspectStyles?**: `boolean`

Register `browserInspectStyles`. Default false.

### navigationTimeoutMs?

> `optional` **navigationTimeoutMs?**: `number`

Navigation timeout. Default 30000.

### actionTimeoutMs?

> `optional` **actionTimeoutMs?**: `number`

Click/type timeout. Default 10000.

### screenshotDir?

> `optional` **screenshotDir?**: `string`

Where screenshots go; a `path` must resolve inside it. Default: a fresh
private directory under the OS temp dir, created on the first screenshot.

### snapshotMaxChars?

> `optional` **snapshotMaxChars?**: `number`

Default `maxChars` of `browserSnapshot`. Default 20000.
