[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / STTFormatTarget

# Type Alias: STTFormatTarget

> **STTFormatTarget** = `"prose"` \| `"notes"` \| `"email"` \| `"chat"` \| `"code"` \| `"terminal"`

Where dictated text goes. `terminal` never gets a line break and keeps
spoken symbols exact; `code` keeps symbols and allows line breaks; `chat`
is casual with no closing full stop; `email`, `notes` and `prose` are
full sentences laid out by meaning (lists, steps, paragraphs).
