[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / ServerSTTEventStore

# Type Alias: ServerSTTEventStore

> **ServerSTTEventStore** = `object`

A store of app events: idempotent by (owner, event id).

## Methods

### accept()

> **accept**(`client`, `events`, `owner`): `Promise`\<[`DashboardSttEventsAccepted`](DashboardSttEventsAccepted.md)\>

#### Parameters

##### client

[`DashboardSttEventClient`](DashboardSttEventClient.md)

##### events

[`DashboardSttEventInput`](DashboardSttEventInput.md)[]

##### owner

[`DashboardSttEventOwner`](DashboardSttEventOwner.md)

#### Returns

`Promise`\<[`DashboardSttEventsAccepted`](DashboardSttEventsAccepted.md)\>

---

### query()

> **query**(`query`): `Promise`\<[`DashboardSttEventRecord`](DashboardSttEventRecord.md)[]\>

#### Parameters

##### query

[`DashboardSttEventsPageQuery`](DashboardSttEventsPageQuery.md)

#### Returns

`Promise`\<[`DashboardSttEventRecord`](DashboardSttEventRecord.md)[]\>

---

### countByType()

> **countByType**(`sinceSeconds`): `Promise`\<`Record`\<`string`, `number`\>\>

Events at or after `sinceSeconds`, by type (every owner).

#### Parameters

##### sinceSeconds

`number`

#### Returns

`Promise`\<`Record`\<`string`, `number`\>\>
