[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / FileOwner

# Type Alias: FileOwner

> **FileOwner** = `object`

The turn an attached file belongs to. Later turns of the same user and
session own it too; without a session it stays with its own call.

## Properties

### sessionId?

> `optional` **sessionId?**: `string` \| `number`

---

### userId?

> `optional` **userId?**: `string` \| `number`

---

### defaults?

> `optional` **defaults?**: `Pick`\<`FileOwner`, `"sessionId"` \| `"userId"`\>

The ids of a call that names none, as they were when it began

---

### ended?

> `optional` **ended?**: `boolean`

The turn is over; what it left running reaches no file through it

---

### enclosing?

> `optional` **enclosing?**: `FileOwner`

The turn this one was started in
