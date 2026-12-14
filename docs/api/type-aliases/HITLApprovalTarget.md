[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / HITLApprovalTarget

# Type Alias: HITLApprovalTarget

> **HITLApprovalTarget** = `object`

The tool registration an approval was given for: the registry entry and
its implementation as they stood when the human was asked. An approved
call runs only while the registry still resolves the tool to exactly this
(the same entry, the same implementation and `execute`, the same name and
server); a tool registered again or changed in place since is not run on
the old approval.

## Properties

### toolId

> **toolId**: `string`

---

### info

> **info**: `object`

---

### implementation

> **implementation**: `object`

---

### execute

> **execute**: `unknown`

---

### name

> **name**: `string`

---

### serverId

> **serverId**: `string` \| `undefined`
