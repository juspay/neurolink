[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / DashboardMonitorSummary

# Type Alias: DashboardMonitorSummary

> **DashboardMonitorSummary** = `object`

`GET <base>/monitor/summary`: aggregates only; no dictated text, tokens or addresses.

## Properties

### generatedAt

> **generatedAt**: `string`

---

### server

> **server**: [`DashboardMonitorServer`](DashboardMonitorServer.md)

---

### requests

> **requests**: [`DashboardMonitorRequests`](DashboardMonitorRequests.md)

---

### app

> **app**: [`DashboardMonitorApp`](DashboardMonitorApp.md)

---

### auth

> **auth**: [`DashboardMonitorAuth`](DashboardMonitorAuth.md)

---

### stt

> **stt**: [`DashboardMonitorStt`](DashboardMonitorStt.md)

---

### dependencies

> **dependencies**: [`DashboardMonitorDependencies`](DashboardMonitorDependencies.md)

---

### liveSockets

> **liveSockets**: \{ `streams`: `number`; `activeStreams`: `number`; `listeners`: `number`; `realtime`: `number`; \} \| `null`

Transcription sockets open at the moment of the request (never cached).
Apps keep a stream connected between dictations, so a deploy waits on
`activeStreams` (audio in the last 30 s), not on `streams`. `null` when the server has no transcription socket.

#### Union Members

##### Type Literal

\{ `streams`: `number`; `activeStreams`: `number`; `listeners`: `number`; `realtime`: `number`; \}

##### streams

> **streams**: `number`

##### activeStreams

> **activeStreams**: `number`

Streams that took audio in the last 30 s: someone dictating or in a meeting.

##### listeners

> **listeners**: `number`

##### realtime

> **realtime**: `number`

---

`null`
