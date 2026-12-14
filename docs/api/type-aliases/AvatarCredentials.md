[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / AvatarCredentials

# Type Alias: AvatarCredentials

> **AvatarCredentials** = `object`

Credential slices for avatar handlers; `credentials.avatar.<key>`.

## Properties

### did?

> `optional` **did?**: [`MediaCredentialSlice`](MediaCredentialSlice.md)

`d-id`.

---

### heygen?

> `optional` **heygen?**: [`MediaCredentialSlice`](MediaCredentialSlice.md)

---

### replicate?

> `optional` **replicate?**: [`MediaReplicateCredentialSlice`](MediaReplicateCredentialSlice.md)

`replicate` / `musetalk`; falls back to top-level `credentials.replicate`.
