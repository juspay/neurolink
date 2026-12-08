[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / DashboardMonitorApp

# Type Alias: DashboardMonitorApp

> **DashboardMonitorApp** = `object`

## Properties

### windows

> **windows**: `Record`\<[`DashboardMonitorWindow`](DashboardMonitorWindow.md), [`DashboardMonitorAppWindow`](DashboardMonitorAppWindow.md)\>

---

### latency

> **latency**: `object`

`dictation.finished` timings over the last hour and the last seven days.

#### releaseToTypedMs

> **releaseToTypedMs**: `object`

##### releaseToTypedMs.1h

> **1h**: [`DashboardMonitorPercentiles`](DashboardMonitorPercentiles.md)

##### releaseToTypedMs.7d

> **7d**: [`DashboardMonitorPercentiles`](DashboardMonitorPercentiles.md)

#### serverTotalMs

> **serverTotalMs**: `object`

##### serverTotalMs.1h

> **1h**: [`DashboardMonitorPercentiles`](DashboardMonitorPercentiles.md)

##### serverTotalMs.7d

> **7d**: [`DashboardMonitorPercentiles`](DashboardMonitorPercentiles.md)

#### firstInterimMs

> **firstInterimMs**: `object`

##### firstInterimMs.1h

> **1h**: [`DashboardMonitorPercentiles`](DashboardMonitorPercentiles.md)

##### firstInterimMs.7d

> **7d**: [`DashboardMonitorPercentiles`](DashboardMonitorPercentiles.md)

---

### baseline7d

> **baseline7d**: [`DashboardMonitorAppWindow`](DashboardMonitorAppWindow.md)

Rates over the last seven days, the baseline the monitor compares an hour against.

---

### versions24h

> **versions24h**: [`DashboardMonitorVersionRow`](DashboardMonitorVersionRow.md)[]

---

### incidents24h

> **incidents24h**: [`DashboardMonitorIncident`](DashboardMonitorIncident.md)[]

---

### memory

> **memory**: [`DashboardMonitorAppMemory`](DashboardMonitorAppMemory.md)[]
