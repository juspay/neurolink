[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / PersistedAccountCooldown

# Type Alias: PersistedAccountCooldown

> **PersistedAccountCooldown** = `object`

Restart-safe cooldown snapshot for one account.

## Properties

### coolingUntil

> **coolingUntil**: `number`

---

### reason

> **reason**: [`AccountCoolingReason`](AccountCoolingReason.md)

---

### updatedAt

> **updatedAt**: `number`

---

### otherCooldown?

> `optional` **otherCooldown?**: `Omit`\<`PersistedAccountCooldown`, `"otherCooldown"`\>

The shorter restriction in the other domain (auth or rate limits).
