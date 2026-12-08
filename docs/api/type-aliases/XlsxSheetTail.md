[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / XlsxSheetTail

# Type Alias: XlsxSheetTail

> **XlsxSheetTail** = `object`

What follows a sheet's data and changes its values: merged ranges and hyperlinks by cell.

## Properties

### merges

> **merges**: [`XlsxMergeRange`](XlsxMergeRange.md)[]

---

### hyperlinks

> **hyperlinks**: `Map`\<`string`, `string`\>

---

### truncated

> **truncated**: `boolean`

A merge or hyperlink past its per-sheet cap was dropped.
