[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / DashboardAppTokenLookupRow

# Type Alias: DashboardAppTokenLookupRow

> **DashboardAppTokenLookupRow** = `object`

What a token lookup returns: the token's own state and its family's.

## Properties

### family_id

> **family_id**: `string`

---

### kind

> **kind**: `"access"` \| `"refresh"`

---

### expired

> **expired**: `boolean`

---

### rotated

> **rotated**: `boolean`

---

### client_id

> **client_id**: `string`

---

### user_id

> **user_id**: `string`

---

### revoked

> **revoked**: `boolean`

---

### last_used_age_s

> **last_used_age_s**: `number`

---

### email

> **email**: `string`

---

### name

> **name**: `string`

---

### hd

> **hd**: `string` \| `null`

---

### disabled

> **disabled**: `boolean` \| `null`

---

### used

> **used**: `boolean`

The token was presented before (access) or redeemed (refresh).

---

### rotated_age_s

> **rotated_age_s**: `number` \| `null`

Seconds since a refresh token was rotated, `null` while it is not.

---

### superseded

> **superseded**: `boolean`

Replaced by a retried refresh before anyone used it; presenting it again revokes the family.
