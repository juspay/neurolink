[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / DashboardTranscribeDecision

# Type Alias: DashboardTranscribeDecision

> **DashboardTranscribeDecision** = `object`

Mirrors `STTDecisionRecord`: the decision model's verdict on one dictionary candidate.

## Properties

### heard

> **heard**: `string`

---

### term

> **term**: `string`

---

### choice

> **choice**: `"term"` \| `"literal"`

---

### probability?

> `optional` **probability?**: `number`

Probability of the chosen reading, when the guard ran.

---

### confidence?

> `optional` **confidence?**: `number`

---

### note?

> `optional` **note?**: `string`

Why no decision was made ("decision model unavailable", "guard off", …).
