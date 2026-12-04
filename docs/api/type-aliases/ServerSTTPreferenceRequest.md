[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / ServerSTTPreferenceRequest

# Type Alias: ServerSTTPreferenceRequest

> **ServerSTTPreferenceRequest** = `object`

What a language-preference hook is told about one transcription request.

## Properties

### userId?

> `optional` **userId?**: `string`

The signed-in user, when the request carried one.

---

### kind

> **kind**: `"stream"` \| `"file"`

`stream`: the WebSocket; `file`: an HTTP transcription.

---

### ownVoice

> **ownVoice**: `boolean`

The request reads only the user's own voice (a dictation, a call's own channel), so its languages are theirs.

---

### dictation?

> `optional` **dictation?**: `boolean`

A dictation (named, or recognised by an older client's config): its `corrected` events drive typing.

---

### languages?

> `optional` **languages?**: readonly `string`[]

Languages the request itself named, most used first.
