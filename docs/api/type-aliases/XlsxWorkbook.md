[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / XlsxWorkbook

# Type Alias: XlsxWorkbook

> **XlsxWorkbook** = `object`

The workbook-level parts a worksheet scan needs, read once per file.

## Properties

### sheets

> `readonly` **sheets**: readonly [`XlsxSheetRef`](XlsxSheetRef.md)[]

---

### sharedStrings

> `readonly` **sharedStrings**: readonly `string`[]

---

### dateStyles

> `readonly` **dateStyles**: readonly `boolean`[]

Indexed by cell style (`s`); true when that style's number format is a date.

---

### date1904

> `readonly` **date1904**: `boolean`

---

### entries

> `readonly` **entries**: `ReadonlyMap`\<`string`, [`BoundedZipEntry`](BoundedZipEntry.md)\>
