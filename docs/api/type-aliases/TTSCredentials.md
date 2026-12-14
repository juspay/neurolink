[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / TTSCredentials

# Type Alias: TTSCredentials

> **TTSCredentials** = `object`

Credential slices for TTS handlers; `credentials.tts.<key>`.

## Properties

### openai?

> `optional` **openai?**: [`MediaCredentialSlice`](MediaCredentialSlice.md)

`openai-tts`.

---

### elevenlabs?

> `optional` **elevenlabs?**: [`MediaCredentialSlice`](MediaCredentialSlice.md)

`elevenlabs` / `elevenlabs-tts`.

---

### azure?

> `optional` **azure?**: `object`

`azure-tts`: a Speech resource key and its region.

#### apiKey?

> `optional` **apiKey?**: `string`

#### region?

> `optional` **region?**: `string`

---

### fishAudio?

> `optional` **fishAudio?**: [`MediaCredentialSlice`](MediaCredentialSlice.md)

`fish-audio`.

---

### sixtydb?

> `optional` **sixtydb?**: [`MediaCredentialSlice`](MediaCredentialSlice.md)

`sixtydb`.

---

### cartesia?

> `optional` **cartesia?**: [`MediaCredentialSlice`](MediaCredentialSlice.md)

`cartesia`.

---

### google?

> `optional` **google?**: `object`

`google-ai` / `vertex` (Google Cloud Text-to-Speech): a service-account
key, as its JSON text or as a path to the key file.

#### serviceAccountKey?

> `optional` **serviceAccountKey?**: `string`

#### credentialsPath?

> `optional` **credentialsPath?**: `string`
