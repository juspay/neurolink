[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / OpenAICompatStepRewrite

# Type Alias: OpenAICompatStepRewrite

> **OpenAICompatStepRewrite** = \{ `conversation`: `Record`\<`string`, `unknown`\>[]; `tail`: \{ `loop`: `Record`\<`string`, `unknown`\>[]; `from`: `number`; \}; \} \| `undefined`

A middleware's rewrite of one step's prompt, kept for a recovery request:
the conversation it sent, and where the loop's own conversation stood then
(the step's tool exchange is appended from there). Undefined when the
prompt went out unchanged.
