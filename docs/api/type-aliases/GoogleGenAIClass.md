[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / GoogleGenAIClass

# Type Alias: GoogleGenAIClass

> **GoogleGenAIClass** = (`cfg`) => [`GenAIClient`](GenAIClient.md)

Google GenAI constructor type
Supports both API key (Google AI Studio) and Vertex AI configurations

## Parameters

### cfg

\{ `apiKey`: `string`; `httpOptions?`: [`GoogleGenAIHttpOptions`](GoogleGenAIHttpOptions.md); \} \| \{ `vertexai`: `boolean`; `project`: `string`; `location`: `string`; `httpOptions?`: [`GoogleGenAIHttpOptions`](GoogleGenAIHttpOptions.md); `googleAuthOptions?`: [`VertexGoogleAuthOptions`](VertexGoogleAuthOptions.md); \}

#### Type Literal

\{ `vertexai`: `boolean`; `project`: `string`; `location`: `string`; `httpOptions?`: [`GoogleGenAIHttpOptions`](GoogleGenAIHttpOptions.md); `googleAuthOptions?`: [`VertexGoogleAuthOptions`](VertexGoogleAuthOptions.md); \}

##### vertexai

`boolean`

##### project

`string`

##### location

`string`

##### httpOptions?

[`GoogleGenAIHttpOptions`](GoogleGenAIHttpOptions.md)

##### googleAuthOptions?

[`VertexGoogleAuthOptions`](VertexGoogleAuthOptions.md)

Explicit service-account auth, in place of ambient ADC.

## Returns

[`GenAIClient`](GenAIClient.md)
