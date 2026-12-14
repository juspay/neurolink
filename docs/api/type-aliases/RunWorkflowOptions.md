[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / RunWorkflowOptions

# Type Alias: RunWorkflowOptions

> **RunWorkflowOptions** = `object`

Options for workflow execution

## Properties

### prompt

> **prompt**: `string`

The user's prompt/query to send to models

---

### conversationHistory?

> `optional` **conversationHistory?**: `object`[]

Optional conversation history for context

#### role

> **role**: `"user"` \| `"assistant"`

#### content

> **content**: `string`

---

### timeout?

> `optional` **timeout?**: `number`

Override default timeout (ms) for this execution

---

### parallelism?

> `optional` **parallelism?**: `number`

Override default parallelism for this execution

---

### verbose?

> `optional` **verbose?**: `boolean`

Enable verbose logging for debugging

---

### metadata?

> `optional` **metadata?**: `Record`\<`string`, [`JsonValue`](JsonValue.md)\>

Optional context/metadata to pass through

---

### streaming?

> `optional` **streaming?**: `boolean`

Enable progressive streaming (yield preliminary response)

---

### credentials?

> `optional` **credentials?**: [`NeurolinkCredentials`](NeurolinkCredentials.md)

Credentials for every provider the workflow builds: ensemble models,
judges and the conditioner's synthesis model. `generate({ workflow })`
passes the call's resolved credentials; a direct caller passes its own.
Omitted, the credentials of the enclosing NeuroLink call (if any) apply.

---

### strictCredentials?

> `optional` **strictCredentials?**: `boolean`

Strict credentials for this run: no workflow provider reads a key from
the environment, and one with no supplied credentials fails with a
`MISSING_CREDENTIAL` error. Can only tighten: inside a strict NeuroLink
call the run is strict whatever this says.
