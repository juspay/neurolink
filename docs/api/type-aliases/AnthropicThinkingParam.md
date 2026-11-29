[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / AnthropicThinkingParam

# Type Alias: AnthropicThinkingParam

> **AnthropicThinkingParam** = \{ `type`: `"enabled"`; `budget_tokens`: `number`; \} \| \{ `type`: `"disabled"`; \} \| \{ `type`: `"adaptive"`; \} \| \{ `type`: `"between_tools"`; \}

The `thinking` block of an Anthropic Messages request, as the direct
Anthropic and Vertex Claude paths build it from `thinkingConfig`.
`adaptive` and `between_tools` are what `fitClaudeThinkingToModel` sends to
models that reject `enabled` or `disabled`.
