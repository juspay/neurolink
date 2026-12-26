[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / CredentialRequirementSource

# Type Alias: CredentialRequirementSource

> **CredentialRequirementSource** = `object`

The slice of a provider descriptor that the strict-mode gate reads. Kept
structural so media and STT descriptors can be checked with the same code.

## Properties

### name

> **name**: `string`

---

### credentialsKey?

> `optional` **credentialsKey?**: `string`

---

### localRuntime?

> `optional` **localRuntime?**: `boolean`

---

### envVars?

> `optional` **envVars?**: `object`

#### apiKey?

> `optional` **apiKey?**: `string`

#### baseURL?

> `optional` **baseURL?**: `string`

#### extraRequired?

> `optional` **extraRequired?**: readonly `string`[]

#### extraRequiredCredentialFields?

> `optional` **extraRequiredCredentialFields?**: `Readonly`\<`Record`\<`string`, `string`\>\>

#### optional?

> `optional` **optional?**: `boolean`
