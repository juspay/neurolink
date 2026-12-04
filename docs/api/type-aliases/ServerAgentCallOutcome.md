[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / ServerAgentCallOutcome

# Type Alias: ServerAgentCallOutcome

> **ServerAgentCallOutcome** = \{ `ok`: `true`; \} \| \{ `ok`: `false`; `code`: `string`; \}

How an agent call ended, as `ServerAgentCallResolution.report` hears it: the client-facing code of a failure.
