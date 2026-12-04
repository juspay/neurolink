[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / DashboardAppAuthorizeRefusal

# Type Alias: DashboardAppAuthorizeRefusal

> **DashboardAppAuthorizeRefusal** = `object`

Why an authorize request was refused before any redirect (an unusable client or redirect URI).

## Properties

### redirectable

> **redirectable**: `boolean`

`true` when the refusal may be sent back to the redirect URI (RFC 6749 §4.1.2.1).

---

### error

> **error**: `"invalid_request"` \| `"unauthorized_client"` \| `"access_denied"`

---

### description

> **description**: `string`
