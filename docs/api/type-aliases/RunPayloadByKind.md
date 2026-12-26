[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / RunPayloadByKind

# Type Alias: RunPayloadByKind

> **RunPayloadByKind** = `object`

## Properties

### decide

> **decide**: [`RunAnswerEvent`](RunAnswerEvent.md)

---

### transcribe

> **transcribe**: [`RunTranscriptEvent`](RunTranscriptEvent.md)

---

### embed

> **embed**: [`RunVectorsEvent`](RunVectorsEvent.md)

---

### image

> **image**: `Extract`\<[`RunMediaEvent`](RunMediaEvent.md), \{ `kind`: `"image"`; \}\>

---

### video

> **video**: `Extract`\<[`RunMediaEvent`](RunMediaEvent.md), \{ `kind`: `"video"`; \}\>

---

### speech

> **speech**: `Extract`\<[`RunMediaEvent`](RunMediaEvent.md), \{ `kind`: `"speech"`; \}\>
