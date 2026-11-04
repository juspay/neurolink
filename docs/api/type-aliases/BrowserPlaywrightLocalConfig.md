[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / BrowserPlaywrightLocalConfig

# Type Alias: BrowserPlaywrightLocalConfig

> **BrowserPlaywrightLocalConfig** = [`BrowserProviderCommonConfig`](BrowserProviderCommonConfig.md) & `object`

Launch a local Chromium through Playwright (needs `playwright` installed).

## Type Declaration

### name

> **name**: `"playwright-local"`

### headless?

> `optional` **headless?**: `boolean`

Default true.

### executablePath?

> `optional` **executablePath?**: `string`

Use this Chromium/Chrome binary instead of Playwright's download.

### channel?

> `optional` **channel?**: `string`

A Playwright channel such as "chrome" or "msedge".

### launchArgs?

> `optional` **launchArgs?**: `string`[]

Extra Chromium command-line arguments.
