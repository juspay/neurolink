[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / XlsxCell

# Type Alias: XlsxCell

> **XlsxCell** = `object`

One cell of a worksheet row. `isNull` marks a styled cell that holds no
value: it occupies its column (so a range extraction prints it as empty)
but is not data, and a row of nothing else is not emitted.

## Properties

### value

> `readonly` **value**: [`XlsxCellValue`](XlsxCellValue.md)

---

### isNull

> `readonly` **isNull**: `boolean`
