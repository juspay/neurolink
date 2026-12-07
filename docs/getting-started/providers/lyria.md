---
title: Google Lyria Provider Guide (music)
description: Generate music with Google Lyria 3 via NeuroLink
keywords: lyria, music generation, google ai, lyria-3
---

# Google Lyria Provider Guide

**Music generation via Google Lyria 3 Pro**

---

## Overview

Lyria 3 Pro is Google's high-quality music generation model accessible
through the Google AI Studio API. NeuroLink dispatches via
`output: { mode: 'music' }` with `provider: 'lyria'`.

### Key Facts

- **Endpoint**: `POST https://generativelanguage.googleapis.com/v1beta/models/lyria-3:generateContent`
- **Output**: Base64 WAV audio
- **Auth**: Google AI Studio API key

---

## Quick Start

### 1. Get an API Key

[https://aistudio.google.com/apikey](https://aistudio.google.com/apikey)

### 2. Configure

Any of these env vars work:

```bash
GOOGLE_AI_LYRIA_API_KEY=your-key
# or
GOOGLE_AI_API_KEY=your-key
# or
GEMINI_API_KEY=your-key
```

### 3. Generate Music

```typescript
import { NeuroLink } from "@juspay/neurolink";
import { writeFileSync } from "node:fs";

const ai = new NeuroLink();
const result = await ai.generate({
  provider: "vertex",
  output: {
    mode: "music",
    music: {
      provider: "lyria",
      prompt: "Uplifting orchestral cinematic with strings and brass",
      duration: 30,
    },
  },
});
if (result.music?.buffer) {
  writeFileSync("./lyria.wav", result.music.buffer);
}
```

---

## CLI Usage

```bash
pnpm run cli generate "Calm piano melody for studying" \
  --provider lyria --musicDuration 60 --musicOutput ./music.wav
```

---

## Configuration Reference

| Environment Variable      | Required (one-of) | Description                                     |
| ------------------------- | ----------------- | ----------------------------------------------- |
| `GOOGLE_AI_LYRIA_API_KEY` | Yes (one-of)      | Lyria-specific API key                          |
| `GOOGLE_AI_API_KEY`       | Yes (one-of)      | General Google AI key                           |
| `GEMINI_API_KEY`          | Yes (one-of)      | Gemini key (alias)                              |
| `LYRIA_MODEL`             | No                | AI Studio model (default `lyria-3-pro-preview`) |
| `LYRIA_BASE_URL`          | No                | AI Studio base URL                              |

A per-call `music.model` overrides the model on either route.

---

## Lyria on Vertex AI

Lyria can run on Vertex AI with the same Google Cloud credentials the
`vertex` provider uses. The route is opt-in: a Google Cloud project in the
environment does not enable it on its own. Set one of the two variables
below, plus a project (`GOOGLE_VERTEX_PROJECT` or `GOOGLE_CLOUD_PROJECT`).

| Environment Variable    | Description                                                           |
| ----------------------- | --------------------------------------------------------------------- |
| `LYRIA_VERTEX_MODEL`    | Opts in and names the model: `lyria-002` (default) or a `lyria-3…` id |
| `LYRIA_VERTEX_LOCATION` | Opts in and sets the location for `lyria-002` (default `us-central1`) |

`lyria-002` returns a WAV of about 30 seconds from the `:predict` endpoint.
Lyria 3 ids are served from the `global` location through `generateContent`
and return MP3.

When an AI Studio key is also set, the key's route is used, except for a
model only Vertex serves (`lyria-002`): that goes to Vertex, or fails with
`MUSIC_PROVIDER_NOT_CONFIGURED` when the Vertex route is not set up.
`LYRIA_VERTEX_LOCATION` must be a plain location id (lower-case letters,
digits and hyphens). `GOOGLE_VERTEX_BASE_URL` replaces the API origin on this
route, as it does for the `vertex` provider.

```typescript
// LYRIA_VERTEX_MODEL=lyria-002 and GOOGLE_VERTEX_PROJECT set, no AI Studio key
const result = await ai.generate({
  provider: "vertex",
  output: {
    mode: "music",
    music: {
      provider: "lyria",
      model: "lyria-002",
      prompt: "Slow ambient pads with a soft piano motif",
    },
  },
});
```

---

## See Also

- [Beatoven Provider](/docs/getting-started/providers/beatoven)
- [ElevenLabs Music Provider](/docs/getting-started/providers/elevenlabs-music)
