[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / TaskManager

# Class: TaskManager

## Constructors

### Constructor

> **new TaskManager**(`neurolink`, `config?`): `TaskManager`

#### Parameters

##### neurolink

[`NeuroLinkExecutable`](../type-aliases/NeuroLinkExecutable.md)

##### config?

[`TaskManagerConfig`](../type-aliases/TaskManagerConfig.md)

#### Returns

`TaskManager`

## Methods

### setEmitter()

> **setEmitter**(`emitter`): `void`

Set the event emitter (called by NeuroLink during integration)

#### Parameters

##### emitter

###### emit

#### Returns

`void`

---

### create()

> **create**(`definition`): `Promise`\<[`Task`](../type-aliases/Task.md)\>

#### Parameters

##### definition

[`TaskDefinition`](../type-aliases/TaskDefinition.md)

#### Returns

`Promise`\<[`Task`](../type-aliases/Task.md)\>

---

### get()

> **get**(`taskId`): `Promise`\<[`Task`](../type-aliases/Task.md) \| `null`\>

#### Parameters

##### taskId

`string`

#### Returns

`Promise`\<[`Task`](../type-aliases/Task.md) \| `null`\>

---

### list()

> **list**(`filter?`): `Promise`\<[`Task`](../type-aliases/Task.md)[]\>

#### Parameters

##### filter?

###### status?

[`TaskStatus`](../type-aliases/TaskStatus.md)

#### Returns

`Promise`\<[`Task`](../type-aliases/Task.md)[]\>

---

### update()

> **update**(`taskId`, `updates`): `Promise`\<[`Task`](../type-aliases/Task.md)\>

#### Parameters

##### taskId

`string`

##### updates

`Partial`\<[`TaskDefinition`](../type-aliases/TaskDefinition.md)\>

#### Returns

`Promise`\<[`Task`](../type-aliases/Task.md)\>

---

### run()

> **run**(`taskId`): `Promise`\<[`TaskRunResult`](../type-aliases/TaskRunResult.md)\>

Run a task immediately (outside of its schedule)

#### Parameters

##### taskId

`string`

#### Returns

`Promise`\<[`TaskRunResult`](../type-aliases/TaskRunResult.md)\>

---

### pause()

> **pause**(`taskId`): `Promise`\<[`Task`](../type-aliases/Task.md)\>

#### Parameters

##### taskId

`string`

#### Returns

`Promise`\<[`Task`](../type-aliases/Task.md)\>

---

### resume()

> **resume**(`taskId`): `Promise`\<[`Task`](../type-aliases/Task.md)\>

#### Parameters

##### taskId

`string`

#### Returns

`Promise`\<[`Task`](../type-aliases/Task.md)\>

---

### delete()

> **delete**(`taskId`): `Promise`\<`void`\>

#### Parameters

##### taskId

`string`

#### Returns

`Promise`\<`void`\>

---

### runs()

> **runs**(`taskId`, `options?`): `Promise`\<[`TaskRunResult`](../type-aliases/TaskRunResult.md)[]\>

#### Parameters

##### taskId

`string`

##### options?

###### limit?

`number`

###### status?

`string`

#### Returns

`Promise`\<[`TaskRunResult`](../type-aliases/TaskRunResult.md)[]\>

---

### shutdown()

> **shutdown**(): `Promise`\<`void`\>

#### Returns

`Promise`\<`void`\>

---

### isHealthy()

> **isHealthy**(): `Promise`\<`boolean`\>

Check if the backend is healthy

#### Returns

`Promise`\<`boolean`\>
