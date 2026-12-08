[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / ServerSTTEventsParse

# Type Alias: ServerSTTEventsParse

> **ServerSTTEventsParse** = \{ `ok`: `true`; `client`: [`DashboardSttEventClient`](DashboardSttEventClient.md); `events`: [`DashboardSttEventInput`](DashboardSttEventInput.md)[]; \} \| \{ `ok`: `false`; `status`: `number`; `code`: `string`; `message`: `string`; \}

A validated `POST /v1/evals/stt/events` body, or why it was refused.
