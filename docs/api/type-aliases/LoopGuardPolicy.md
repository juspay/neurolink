[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / LoopGuardPolicy

# Type Alias: LoopGuardPolicy

> **LoopGuardPolicy** = `object`

Tuning for planLoopGuardReclaim.

## Properties

### availableInputTokens

> **availableInputTokens**: `number`

---

### fixedOverheadTokens

> **fixedOverheadTokens**: `number`

System prompt + tool definitions — rides outside the message array.

---

### thresholdRatio?

> `optional` **thresholdRatio?**: `number`

Fraction of the window at which the guard fires.

---

### lowWaterRatio?

> `optional` **lowWaterRatio?**: `number`

Fraction of the window the guard reclaims down to once it fires.

---

### protectedTailCount?

> `optional` **protectedTailCount?**: `number`

Newest entries the guard leaves out of its pruning and dropping stages.
One exception: a tool result in this tail that alone exceeds the
threshold is replaced by a preview (the planner's last stage), since the
request could not fit otherwise. Every other protected entry is sent
unchanged.

---

### calibration?

> `optional` **calibration?**: `number`

Observed/estimated token ratio, used to tighten both marks.

---

### elisionNoteTokens?

> `optional` **elisionNoteTokens?**: `number`

Cost of the note an adapter inserts where history was dropped. Reserved
once the first batch is dropped, so the projection (and the estimate the
adapter reports for the request it sends) includes the note.
