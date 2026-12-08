[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / DashboardMonitorAppWindow

# Type Alias: DashboardMonitorAppWindow

> **DashboardMonitorAppWindow** = `object`

App events of one window: a count per event type plus derived dictation figures.

## Properties

### types

> **types**: `Record`\<`string`, `number`\>

---

### users

> **users**: `number`

People who sent any event.

---

### dictations

> **dictations**: `number`

Dictations that ended: finished + empty + lost.

---

### lost

> **lost**: `number`

Dictations the app could not deliver: `fallback.failed` + failed `dictation.fallback`.

---

### usersLosing

> **usersLosing**: `number`

People with at least one lost dictation.

---

### notPasted

> **notPasted**: `number`

`dictation.finished` whose outcome was not pasted (e.g. `noPermission`).
