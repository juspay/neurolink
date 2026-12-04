[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / DashboardSqlClient

# Type Alias: DashboardSqlClient

> **DashboardSqlClient** = `object`

What the SQL client behind the store must offer; pglite satisfies it.
`query` is one parameterised statement (the extended protocol, which refuses
a script); `exec` runs a multi-statement script such as a migration.

## Methods

### query()

> **query**\<`T`\>(`sql`, `params?`): `Promise`\<\{ `rows`: `T`[]; \}\>

#### Type Parameters

##### T

`T`

#### Parameters

##### sql

`string`

##### params?

`unknown`[]

#### Returns

`Promise`\<\{ `rows`: `T`[]; \}\>

---

### exec()

> **exec**(`sql`): `Promise`\<`unknown`\>

#### Parameters

##### sql

`string`

#### Returns

`Promise`\<`unknown`\>

---

### close()

> **close**(): `Promise`\<`void`\>

#### Returns

`Promise`\<`void`\>
