[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / BrowserPageStyleReport

# Type Alias: BrowserPageStyleReport

> **BrowserPageStyleReport** = `object`

Output of the in-page style inspection script (`browserInspectStyles`).

## Properties

### elements

> **elements**: [`BrowserElementStyles`](BrowserElementStyles.md)[]

---

### rootVariables

> **rootVariables**: `Record`\<`string`, `string`\>

`:root` / `html` custom properties and their computed values.

---

### variableCount

> **variableCount**: `number`

How many custom properties were found (may exceed `rootVariables`).

---

### fontFaces

> **fontFaces**: `Record`\<`string`, `string`\>[]

`@font-face` rules: family, src, weight, style.

---

### loadedFonts

> **loadedFonts**: `string`[]

Font families the page actually loaded.

---

### inaccessibleStylesheets

> **inaccessibleStylesheets**: `number`

Cross-origin stylesheets whose rules could not be read.
