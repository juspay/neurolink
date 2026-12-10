[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / OmniInteractionRequest

# Type Alias: OmniInteractionRequest

> **OmniInteractionRequest** = `object`

Body of `POST .../locations/global/interactions` for a Gemini Omni video.

## Properties

### model

> **model**: `string`

---

### input

> **input**: ([`OmniInteractionContent`](OmniInteractionContent.md) \| [`OmniInteractionUserTurn`](OmniInteractionUserTurn.md))[]

---

### response_format

> **response_format**: [`OmniVideoResponseFormat`](OmniVideoResponseFormat.md)[]

---

### generation_config?

> `optional` **generation_config?**: `object`

#### seed?

> `optional` **seed?**: `number`

#### video_config?

> `optional` **video_config?**: `object`

##### video_config.task

> **task**: [`OmniVideoTask`](OmniVideoTask.md)

---

### store?

> `optional` **store?**: `boolean`

---

### background?

> `optional` **background?**: `boolean`

---

### previous_interaction_id?

> `optional` **previous_interaction_id?**: `string`
