[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / BrowserSnapshotRoleTables

# Type Alias: BrowserSnapshotRoleTables

> **BrowserSnapshotRoleTables** = `object`

Role lookup tables handed to the in-page snapshot script.

## Properties

### skipTags

> **skipTags**: `string`[]

---

### interactiveRoles

> **interactiveRoles**: `string`[]

---

### leafRoles

> **leafRoles**: `string`[]

---

### structuralRoles

> **structuralRoles**: `string`[]

---

### tagRoles

> **tagRoles**: `Record`\<`string`, `string`\>

Implicit role by lower-case tag name.

---

### inputRoles

> **inputRoles**: `Record`\<`string`, `string`\>

Implicit role of `<input>` by type; "" means not exposed.
