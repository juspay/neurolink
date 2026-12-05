[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / DashboardMonitorStt

# Type Alias: DashboardMonitorStt

> **DashboardMonitorStt** = \{ `spans`: `number`; `errors`: `number`; `fallbacks`: `number`; `formatEnabled`: `number`; `formatted`: `number`; `byProvider`: `object`[]; `errorLogs15m`: `Record`\<`string`, `number`\>; `appEventsMirror`: \{ `database`: `number`; `telemetry`: `number`; \} \| `null`; \} \| `null`

Server-side STT spans (OpenObserve) over the last hour; `null` when the store is not configured or did not answer.

## Union Members

### Type Literal

\{ `spans`: `number`; `errors`: `number`; `fallbacks`: `number`; `formatEnabled`: `number`; `formatted`: `number`; `byProvider`: `object`[]; `errorLogs15m`: `Record`\<`string`, `number`\>; `appEventsMirror`: \{ `database`: `number`; `telemetry`: `number`; \} \| `null`; \}

#### spans

> **spans**: `number`

#### errors

> **errors**: `number`

#### fallbacks

> **fallbacks**: `number`

#### formatEnabled

> **formatEnabled**: `number`

Whole-recording transcriptions that asked for correction (live streams do not report formatting).

#### formatted

> **formatted**: `number`

Of those, the ones whose text came back formatted.

#### byProvider

> **byProvider**: `object`[]

#### errorLogs15m

> **errorLogs15m**: `Record`\<`string`, `number`\>

Error-level log lines in the last 15 minutes, per stream.

#### appEventsMirror

> **appEventsMirror**: \{ `database`: `number`; `telemetry`: `number`; \} \| `null`

App events from 24 h to 10 min ago in the database and in the telemetry
store's copy (`vaani_events`); the analytics read the copy, so a gap means
wrong figures. `null` when the store could not be asked.

---

`null`
