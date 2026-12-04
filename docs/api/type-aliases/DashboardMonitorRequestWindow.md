[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / DashboardMonitorRequestWindow

# Type Alias: DashboardMonitorRequestWindow

> **DashboardMonitorRequestWindow** = `object`

Response counts for one window. `rejected413` also counts bodies refused before routing.

## Properties

### total

> **total**: `number`

---

### s4xx

> **s4xx**: `number`

---

### s5xx

> **s5xx**: `number`

---

### rejected413

> **rejected413**: `number`

---

### unauthorized401

> **unauthorized401**: `number`

---

### rateLimited429

> **rateLimited429**: `number`

---

### unhandled

> **unhandled**: `number`

Errors the framework caught (a handler threw).
