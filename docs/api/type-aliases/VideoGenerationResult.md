[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / VideoGenerationResult

# Type Alias: VideoGenerationResult

> **VideoGenerationResult** = `object`

Result type for generated video content

Returned in `GenerateResult.video` when video generation is successful.
Contains the raw video buffer and associated metadata.

## Example

```typescript
const result = await neurolink.generate({
  input: { text: "Product showcase", images: [imageBuffer] },
  provider: "vertex",
  model: "veo-3.1",
  output: { mode: "video" },
});

if (result.video) {
  writeFileSync("output.mp4", result.video.data);
  console.log(`Duration: ${result.video.metadata?.duration}s`);
}
```

## Properties

### data

> **data**: `Buffer`

Raw video data as Buffer

---

### mediaType

> **mediaType**: `"video/mp4"` \| `"video/webm"`

Video media type

---

### metadata?

> `optional` **metadata?**: `object`

Video metadata

#### filename?

> `optional` **filename?**: `string`

Original filename if applicable

#### duration?

> `optional` **duration?**: `number`

Video duration in seconds

#### dimensions?

> `optional` **dimensions?**: `object`

Video dimensions

##### dimensions.width

> **width**: `number`

##### dimensions.height

> **height**: `number`

#### frameRate?

> `optional` **frameRate?**: `number`

Frame rate in fps

#### codec?

> `optional` **codec?**: `string`

Video codec used

#### model?

> `optional` **model?**: `string`

Model used for generation

#### provider?

> `optional` **provider?**: `string`

Provider used for generation

#### aspectRatio?

> `optional` **aspectRatio?**: `string`

Aspect ratio of the video

#### audioEnabled?

> `optional` **audioEnabled?**: `boolean`

Whether audio was enabled during generation

#### processingTime?

> `optional` **processingTime?**: `number`

Processing time in milliseconds

#### durationSeconds?

> `optional` **durationSeconds?**: `number`

Duration in seconds (same value as `duration`).

#### resolution?

> `optional` **resolution?**: `string`

Resolution that was requested from the provider.

#### interactionId?

> `optional` **interactionId?**: `string`

Gemini Omni: id of the stored interaction. Pass it back as
`output.video.edit.interactionId` to edit, extend or upscale this clip
(Google keeps it for up to 7 days).

#### task?

> `optional` **task?**: `string`

Gemini Omni: the task that ran ("text_to_video", "upscale", ...).

#### seed?

> `optional` **seed?**: `number`

Seed sent with the request, if any.

#### outputUri?

> `optional` **outputUri?**: `string`

Cloud Storage URI of the result, when `outputGcsUri` was set.

#### tokenUsage?

> `optional` **tokenUsage?**: `object`

Token usage reported by the provider (Gemini Omni bills video as output tokens).

##### tokenUsage.input

> **input**: `number`

##### tokenUsage.output

> **output**: `number`

##### tokenUsage.total

> **total**: `number`

#### estimatedCostUsd?

> `optional` **estimatedCostUsd?**: `number`

Estimated cost in USD from the provider's published rates, when known.

#### segmentCount?

> `optional` **segmentCount?**: `number`

Number of main segments in the video

#### transitionCount?

> `optional` **transitionCount?**: `number`

Number of transition clips generated

#### clipDuration?

> `optional` **clipDuration?**: `number`

Duration of each main clip in seconds

#### transitionDurations?

> `optional` **transitionDurations?**: `number`[]

Durations of each transition in seconds (one per transition)

#### segments?

> `optional` **segments?**: `object`[]

Per-segment metadata

#### transitions?

> `optional` **transitions?**: `object`[]

Per-transition metadata
