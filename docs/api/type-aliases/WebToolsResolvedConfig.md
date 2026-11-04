[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / WebToolsResolvedConfig

# Type Alias: WebToolsResolvedConfig

> **WebToolsResolvedConfig** = `object`

`WebToolsConfig` with every default applied.

## Properties

### fetcher

> **fetcher**: `string`

---

### fetchers

> **fetchers**: `Record`\<`string`, [`WebFetcherOptions`](WebFetcherOptions.md)\>

---

### fallback

> **fallback**: `string`[]

---

### timeoutMs

> **timeoutMs**: `number`

---

### maxChars

> **maxChars**: `number`

---

### maxBytes

> **maxBytes**: `number`

---

### userAgent

> **userAgent**: `string`

---

### respectRobotsTxt

> **respectRobotsTxt**: `boolean`

---

### maxCrawlChars

> **maxCrawlChars**: `number`

---

### crawlTimeoutMs

> **crawlTimeoutMs**: `number`

---

### perOriginConcurrency

> **perOriginConcurrency**: `number`

---

### perOriginDelayMs

> **perOriginDelayMs**: `number`

---

### allowPrivateNetwork

> **allowPrivateNetwork**: `boolean`

---

### allowedPrivateHosts

> **allowedPrivateHosts**: `string`[]

---

### allowHttp

> **allowHttp**: `boolean`

---

### neurolink?

> `optional` **neurolink?**: [`WebExtractGenerator`](WebExtractGenerator.md)

---

### extract

> **extract**: `NonNullable`\<[`WebToolsConfig`](WebToolsConfig.md)\[`"extract"`\]\>
