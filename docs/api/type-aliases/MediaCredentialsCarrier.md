[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / MediaCredentialsCarrier

# Type Alias: MediaCredentialsCarrier

> **MediaCredentialsCarrier** = `object`

What the media processors read off a credentials object. Declared
structurally, like `STTCredentialsCarrier`, so the media types do not have
to import `NeurolinkCredentials`; a `NeurolinkCredentials` value satisfies
it.

## Properties

### tts?

> `optional` **tts?**: [`TTSCredentials`](TTSCredentials.md)

---

### realtime?

> `optional` **realtime?**: [`RealtimeCredentials`](RealtimeCredentials.md)

---

### music?

> `optional` **music?**: [`MusicCredentials`](MusicCredentials.md)

---

### avatar?

> `optional` **avatar?**: [`AvatarCredentials`](AvatarCredentials.md)

---

### replicate?

> `optional` **replicate?**: [`MediaReplicateCredentialSlice`](MediaReplicateCredentialSlice.md)
