[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / VideoEditRequest

# Type Alias: VideoEditRequest

> **VideoEditRequest** = `object`

Follow-up operation on an existing clip — Gemini Omni only. Give exactly
one source: `interactionId` (from an earlier result's
`video.metadata.interactionId`) or `video` / `videoUri` (a clip of 3-15 s).

## Properties

### task

> **task**: `"edit"` \| `"extend"` \| `"upscale"`

- `"edit"`: change the clip as the prompt says; output length equals input.
- `"extend"`: append `length` seconds (3-10) to the end; 30 s total cap.
- `"upscale"`: raise `resolution` (360p to 720p/1080p, 720p to 1080p/4k).

---

### interactionId?

> `optional` **interactionId?**: `string`

Interaction id of a stored Omni result to operate on (`previous_interaction_id`).

---

### video?

> `optional` **video?**: `Buffer`

Source clip bytes, sent inline (mp4, mov, webm, ...).

---

### videoUri?

> `optional` **videoUri?**: `string`

Source clip as a Cloud Storage URI (`gs://bucket/clip.mp4`).
