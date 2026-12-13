[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / TurnAttemptScope

# Type Alias: TurnAttemptScope

> **TurnAttemptScope** = `object`

One attempt at a generate() or stream() turn, as the restart guard sees it.
Every tool execution that starts inside it counts here and in each enclosing
attempt, so a layer that would restart the turn can tell a tool already ran.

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

---

### abandoned?

> `optional` **abandoned?**: `boolean`

Set when the attempt ended in an error: work still queued for it must not start a tool.

---

### toolsRefused?

> `optional` **toolsRefused?**: `boolean`

Set on a scope made to refuse tool starts (a tools-off replacement after
a tool ran). Unlike a plain ended attempt, work that asks for a fresh
attempt while inside it is refused too.
