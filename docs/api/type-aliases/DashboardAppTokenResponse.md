[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / DashboardAppTokenResponse

# Type Alias: DashboardAppTokenResponse

> **DashboardAppTokenResponse** = `object`

`POST /api/auth/app/token` success body (RFC 6749 §5.1, plus the user).

## Properties

### access_token

> **access_token**: `string`

---

### token_type

> **token_type**: `"Bearer"`

---

### expires_in

> **expires_in**: `number`

Seconds until the access token expires (3600).

---

### refresh_token

> **refresh_token**: `string`

---

### refresh_expires_in

> **refresh_expires_in**: `number`

Seconds until the refresh token expires (60 days); a refresh returns a new one.

---

### user

> **user**: `object`

#### id

> **id**: `string`

#### email

> **email**: `string`

#### name

> **name**: `string`
