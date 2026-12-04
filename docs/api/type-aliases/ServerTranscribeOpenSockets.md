[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / ServerTranscribeOpenSockets

# Type Alias: ServerTranscribeOpenSockets

> **ServerTranscribeOpenSockets** = `object`

Transcription WebSockets open right now, by kind.

## Properties

### streams

> **streams**: `number`

Live transcription streams connected (apps keep one open between dictations).

---

### activeStreams

> **activeStreams**: `number`

Of those, the ones that took audio in the last 30 s: someone dictating or in a meeting.

---

### listeners

> **listeners**: `number`

Caption subscribers following someone else's stream.

---

### realtime

> **realtime**: `number`

OpenAI Realtime-style transcription sessions.
