[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / MusicCredentials

# Type Alias: MusicCredentials

> **MusicCredentials** = `object`

Credential slices for music handlers; `credentials.music.<key>`.

## Properties

### beatoven?

> `optional` **beatoven?**: [`MediaCredentialSlice`](MediaCredentialSlice.md)

---

### elevenlabs?

> `optional` **elevenlabs?**: [`MediaCredentialSlice`](MediaCredentialSlice.md)

`elevenlabs-music` / `elevenlabs-sound`.

---

### lyria?

> `optional` **lyria?**: [`MediaCredentialSlice`](MediaCredentialSlice.md)

`lyria` through AI Studio. The Vertex route takes no per-call key.

---

### replicate?

> `optional` **replicate?**: [`MediaReplicateCredentialSlice`](MediaReplicateCredentialSlice.md)

`replicate` / `musicgen`; falls back to top-level `credentials.replicate`.
