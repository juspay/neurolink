[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / OmniInteraction

# Type Alias: OmniInteraction

> **OmniInteraction** = `object`

Interaction resource returned by `POST` / `GET .../interactions[/ID]`.
Status values: in_progress, requires_action, completed, failed, cancelled,
incomplete.

## Properties

### id?

> `optional` **id?**: `string`

---

### status?

> `optional` **status?**: `string`

---

### model?

> `optional` **model?**: `string`

---

### steps?

> `optional` **steps?**: [`OmniInteractionStep`](OmniInteractionStep.md)[]

---

### outputs?

> `optional` **outputs?**: [`OmniInteractionContent`](OmniInteractionContent.md)[]

Older Interactions API responses put the output items here.

---

### usage?

> `optional` **usage?**: `object`

#### total_tokens?

> `optional` **total_tokens?**: `number`

#### total_input_tokens?

> `optional` **total_input_tokens?**: `number`

#### total_output_tokens?

> `optional` **total_output_tokens?**: `number`

#### total_thought_tokens?

> `optional` **total_thought_tokens?**: `number`

---

### errors?

> `optional` **errors?**: `object`[]

#### code?

> `optional` **code?**: `string`

#### message?

> `optional` **message?**: `string`

---

### error?

> `optional` **error?**: `object`

#### code?

> `optional` **code?**: `string` \| `number`

#### message?

> `optional` **message?**: `string`

#### status?

> `optional` **status?**: `string`
