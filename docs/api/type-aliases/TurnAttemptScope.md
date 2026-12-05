[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / TurnAttemptScope

# Type Alias: TurnAttemptScope

> **TurnAttemptScope** = `object`

One attempt at a generate() or stream() turn, as the restart guard sees it.
Every tool execution that starts inside the attempt's async context counts
here and in each enclosing attempt, so a retry, fallback or recovery that
would start the turn again can tell that a tool already ran.

## Properties

### toolsStarted

> **toolsStarted**: `number`

Tool executions that started inside this attempt.

---

### parent?

> `optional` **parent?**: `TurnAttemptScope`

The attempt this one runs inside, if any.

---

### commitFloor

> **commitFloor**: `number`

The commit sequence when the attempt started. A mark at or below this
floor was set before the attempt began (an error object reused here).
