[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / ServerAgentCallResolution

# Type Alias: ServerAgentCallResolution

> **ServerAgentCallResolution** = \{ `ok`: `true`; `provider?`: `string`; `model?`: `string`; `credentials?`: [`NeurolinkCredentials`](NeurolinkCredentials.md); `label?`: `string`; `report?`: (`outcome`) => `void`; `record?`: (`usage`) => `Promise`\<`void`\>; \} \| \{ `ok`: `false`; `code`: `string`; `message`: `string`; `status`: `number`; \}

What `resolveCall` decided: the call to make, or the refusal to answer with.

## Union Members

### Type Literal

\{ `ok`: `true`; `provider?`: `string`; `model?`: `string`; `credentials?`: [`NeurolinkCredentials`](NeurolinkCredentials.md); `label?`: `string`; `report?`: (`outcome`) => `void`; `record?`: (`usage`) => `Promise`\<`void`\>; \}

#### ok

> **ok**: `true`

#### provider?

> `optional` **provider?**: `string`

#### model?

> `optional` **model?**: `string`

#### credentials?

> `optional` **credentials?**: [`NeurolinkCredentials`](NeurolinkCredentials.md)

#### label?

> `optional` **label?**: `string`

The name error messages use for the provider (a custom endpoint's display name).

#### report?

> `optional` **report?**: (`outcome`) => `void`

Told how the call ended, so a refusal can be remembered and a success can clear it.

##### Parameters

###### outcome

[`ServerAgentCallOutcome`](ServerAgentCallOutcome.md)

##### Returns

`void`

#### record?

> `optional` **record?**: (`usage`) => `Promise`\<`void`\>

Told once what a finished call spent: after a completed call, and
after a failed or abandoned one whose usage is known. The route
awaits it but never fails the request on its error.

##### Parameters

###### usage

[`ServerAgentCallUsage`](ServerAgentCallUsage.md)

##### Returns

`Promise`\<`void`\>

---

### Type Literal

\{ `ok`: `false`; `code`: `string`; `message`: `string`; `status`: `number`; \}
