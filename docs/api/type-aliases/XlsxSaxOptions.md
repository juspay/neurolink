[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / XlsxSaxOptions

# Type Alias: XlsxSaxOptions

> **XlsxSaxOptions** = `object`

Options handed to `sax.parser` by the spreadsheet reader. Spelled out here
because `@types/sax` (a devDependency consumers do not install) omits
`strictEntities`, which sax 1.x reads to limit entities to the five XML ones.

## Properties

### trim

> **trim**: `boolean`

---

### normalize

> **normalize**: `boolean`

---

### lowercase

> **lowercase**: `boolean`

---

### xmlns

> **xmlns**: `boolean`

---

### position

> **position**: `boolean`

---

### strictEntities

> **strictEntities**: `boolean`
