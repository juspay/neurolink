[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / DashboardAppConsentDetails

# Type Alias: DashboardAppConsentDetails

> **DashboardAppConsentDetails** = `object`

`GET /api/auth/app/authorize/details`: what the dashboard's consent page shows, checked by the server.

## Properties

### consentToken

> **consentToken**: `string`

One-time token the decision POST must carry (bound to this session and request, 10 min).

---

### client

> **client**: `object`

#### id

> **id**: `string`

#### name

> **name**: `string`

---

### deviceName?

> `optional` **deviceName?**: `string`

The device the app named, if any.

---

### user

> **user**: `object`

The signed-in person the app will act as.

#### email

> **email**: `string`

#### name

> **name**: `string`
