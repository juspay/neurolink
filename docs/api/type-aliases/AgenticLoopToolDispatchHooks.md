[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / AgenticLoopToolDispatchHooks

# Type Alias: AgenticLoopToolDispatchHooks

> **AgenticLoopToolDispatchHooks** = `object`

Opt-in changes to how the engine dispatches a step's tool calls. Every field
is off by default, so an adapter that sets none behaves exactly as before.

They exist for a `generate()` path moving onto the engine from the native
generate loop, which did each of these things: an adapter turns on the ones
its callers already rely on rather than changing what they observe.

## Properties

### validateInput?

> `readonly` `optional` **validateInput?**: (`tool`, `args`, `call`) => `Promise`\<\{ `input`: `unknown`; `error?`: `string`; \}\>

Check a call's input before the tool runs. Returns the input to run with
(a validator may convert it, such as a date string into a `Date`), or an
`error` that refuses the call: the tool does not run and the model gets
the error as the tool's result. The input it returns is what the call's
execution record and tool result carry. A hook that throws refuses that
call.

#### Parameters

##### tool

###### execute?

`unknown`

##### args

`Record`\<`string`, `unknown`\>

##### call

[`AgenticLoopToolCall`](AgenticLoopToolCall.md)

#### Returns

`Promise`\<\{ `input`: `unknown`; `error?`: `string`; \}\>

---

### onRejectedCall?

> `readonly` `optional` **onRejectedCall?**: (`name`, `error`, `toolCallId`) => `void`

Told about a call the engine refused before running it: a tool that does
not exist, or input `validateInput` rejected. Not called for a tool that
ran and failed.

#### Parameters

##### name

`string`

##### error

`string`

##### toolCallId

`string`

#### Returns

`void`

---

### bareFailurePayload?

> `readonly` `optional` **bareFailurePayload?**: `boolean`

A tool that throws goes back to the model as `{ error }` rather than
`{ error, status: "failed" }`.

---

### noDefaultToolTimeout?

> `readonly` `optional` **noDefaultToolTimeout?**: `boolean`

No per-tool deadline unless the caller set `toolTimeoutMs`. Without this
the engine's default deadline applies when the caller set none.

---

### recordToolTiming?

> `readonly` `optional` **recordToolTiming?**: `boolean`

Record when each call started and ended, on its `toolExecutions` entry and
on the tool result handed to `buildToolResultMessages`.
