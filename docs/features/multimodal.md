---
title: Multimodal Capabilities Guide
description: Comprehensive guide to NeuroLink's multimodal input support including images, PDFs, CSV files, and audio
keywords: multimodal, vision, images, pdf, csv, audio, document processing, file inputs
---

# Multimodal Capabilities Guide

NeuroLink provides comprehensive multimodal support, allowing you to combine text with various media types in a single AI interaction. This guide covers all supported input types, provider capabilities, and best practices.

## Overview

**Supported Input Types:**

- **Images** - JPEG, PNG, GIF, WebP, AVIF, HEIC (vision-capable models)
- **PDFs** - Document analysis and content extraction
- **CSV/Spreadsheets** - Data analysis and tabular content processing
- **Audio** - Transcription, analysis, and real-time voice input ([Audio Input Guide](audio-input.md))
- **Documents** - Excel, Word, RTF, OpenDocument formats ([File Processors Guide](file-processors.md))
- **Data Files** - JSON, YAML, XML with validation and formatting
- **Markup** - HTML, SVG, Markdown with security sanitization
- **Source Code** - 50+ programming languages with syntax detection

All multimodal inputs work seamlessly across both the CLI and SDK, with automatic format detection and provider-specific optimization.

> **New in 2026:** NeuroLink now supports 17+ file types through the ProcessorRegistry system. See the [File Processors Guide](file-processors.md) for comprehensive documentation.

---

## Provider Support Matrix

Not all providers support all multimodal capabilities. Use this matrix to select the right provider for your use case.

### Vision (Images)

| Provider              | Supported | Recommended Models                                     | Max Images | Max Size | Notes                                |
| --------------------- | --------- | ------------------------------------------------------ | ---------- | -------- | ------------------------------------ |
| **OpenAI**            | ✅        | `gpt-4o`, `gpt-4o-mini`, `gpt-5.2`                     | 10         | ~20 MB   | Best for general vision tasks        |
| **Azure OpenAI**      | ✅        | `gpt-4o`, `gpt-4o-mini`                                | 10         | ~20 MB   | Same as OpenAI                       |
| **Google AI Studio**  | ✅        | `gemini-2.5-pro`, `gemini-2.5-flash`, `gemini-3-flash` | 16         | ~20 MB   | Excellent for visual reasoning       |
| **Google Vertex AI**  | ✅        | `gemini-2.5-pro`, `gemini-2.5-flash`, Claude models    | 16/20      | ~20 MB   | Gemini: 16 images, Claude: 20 images |
| **Anthropic**         | ✅        | `claude-3.5-sonnet`, `claude-3.7-sonnet`               | 20         | ~20 MB   | Strong visual understanding          |
| **AWS Bedrock**       | ✅        | Claude models                                          | 20         | ~20 MB   | Same as Anthropic                    |
| **Ollama**            | ✅        | `llava`, `bakllava`, `llava-phi3`                      | 10         | Varies   | Local vision models                  |
| **LiteLLM**           | ✅        | Depends on upstream                                    | 10         | Varies   | Proxy to vision-capable models       |
| **Mistral**           | ✅        | `pixtral-12b-2409`, `pixtral-large-2411`               | 10         | ~20 MB   | Multimodal Mistral models            |
| **OpenRouter**        | ✅        | Depends on model                                       | 10         | Varies   | Routes to various vision models      |
| **Hugging Face**      | ⚠️        | Limited                                                | Varies     | Varies   | Model-dependent                      |
| **AWS SageMaker**     | ❌        | N/A                                                    | -          | -        | Not supported                        |
| **OpenAI Compatible** | ⚠️        | Depends on endpoint                                    | Varies     | Varies   | Server-dependent                     |

**Legend:**

- ✅ Full support with multiple models
- ⚠️ Limited or server-dependent support
- ❌ Not supported

### PDF Documents

| Provider              | Supported | Max Size | Max Pages | Processing Mode  | Notes                                   |
| --------------------- | --------- | -------- | --------- | ---------------- | --------------------------------------- |
| **Google Vertex AI**  | ✅        | 5 MB     | 100       | Native PDF       | Best for document analysis              |
| **Anthropic**         | ✅        | 5 MB     | 100       | Native PDF       | Claude excels at document understanding |
| **AWS Bedrock**       | ✅        | 5 MB     | 100       | Native PDF       | Via Claude models                       |
| **Google AI Studio**  | ✅        | 2000 MB  | 100       | Native PDF       | Handles very large files                |
| **OpenAI**            | ✅        | 10 MB    | 100       | Files API        | `gpt-4o`, `gpt-4o-mini`, `o1`           |
| **Azure OpenAI**      | ✅        | 10 MB    | 100       | Files API        | Uses OpenAI Files API                   |
| **LiteLLM**           | ✅        | 10 MB    | 100       | Proxy            | Depends on upstream model               |
| **OpenAI Compatible** | ✅        | 10 MB    | 100       | Varies           | Server-dependent                        |
| **Mistral**           | ✅        | 10 MB    | 100       | Native PDF       | Native support                          |
| **Hugging Face**      | ✅        | 10 MB    | 100       | Model-dependent  | Varies by model                         |
| **Ollama**            | ❌        | -        | -         | -                | Not supported                           |
| **OpenRouter**        | ⚠️        | Varies   | Varies    | Depends on model | Route-dependent                         |
| **AWS SageMaker**     | ❌        | -        | -         | -                | Not supported                           |

### CSV/Spreadsheet Data

| Provider                | Supported | Max Rows | Format Options      | Notes                             |
| ----------------------- | --------- | -------- | ------------------- | --------------------------------- |
| **Supported Providers** | ✅        | 10,000   | raw, json, markdown | Broad support - processed as text |

CSV support works across **supported providers** because files are converted to text before sending to the AI model. The file is parsed and formatted (raw CSV, JSON, or Markdown table) before inclusion in the prompt.

**Format Recommendations:**

- **Raw format** - Best for large files (minimal token usage)
- **JSON format** - Best for structured data processing
- **Markdown format** - Best for small datasets (<100 rows), readable tables

### Audio Input

| Provider             | Native Audio | Transcription | Real-time | Max Duration | Notes                               |
| -------------------- | ------------ | ------------- | --------- | ------------ | ----------------------------------- |
| **Google AI Studio** | ✅           | ✅            | ✅        | 1 hour       | Best for real-time voice            |
| **Google Vertex AI** | ✅           | ✅            | ✅        | 1 hour       | Native Gemini audio support         |
| **OpenAI**           | ❌           | ✅ Whisper    | ❌        | 25 MB        | Excellent transcription accuracy    |
| **Azure OpenAI**     | ❌           | ✅ Whisper    | ❌        | 25 MB        | Via Whisper integration             |
| **Anthropic**        | ❌           | Via fallback  | ❌        | -            | Uses transcription approach         |
| **AWS Bedrock**      | ❌           | Via fallback  | ❌        | -            | Uses transcription approach         |
| **Others**           | ❌           | Via fallback  | ❌        | -            | Audio transcribed before processing |

For comprehensive audio documentation, see the [Audio Input Guide](audio-input.md).

---

### Video

Two mechanisms, and which one a provider gets changes what it can answer.

**Native (inline)** — the video file itself travels in the request. The model
sees continuous motion and hears the audio track. Only Google's Gemini front
ends accept this today.

**Frame extraction** — ffmpeg pulls keyframes at intervals and they are
attached as ordinary images, alongside a metadata summary in the prompt text.
The model sees a handful of stills and hears nothing.

| Provider                             | Mechanism        | Inline ceiling | Audio track | Default frame budget |
| ------------------------------------ | ---------------- | -------------- | ----------- | -------------------- |
| **Google AI Studio**                 | Native (inline)  | 14 MB          | ✅ heard    | 16 (fallback only)   |
| **Google Vertex AI** (Gemini models) | Native (inline)  | 14 MB          | ✅ heard    | 16 (fallback only)   |
| **OpenAI / Azure OpenAI**            | Frame extraction | –              | ❌          | 8                    |
| **Anthropic / AWS Bedrock**          | Frame extraction | –              | ❌          | 8                    |
| **Mistral**                          | Frame extraction | –              | ❌          | 8                    |
| **LiteLLM / OpenRouter**             | Frame extraction | –              | ❌          | 8                    |
| **Ollama / llama.cpp**               | Frame extraction | –              | ❌          | 4                    |

The 14 MB ceiling is one **shared source-byte budget for the whole request**,
not a separate per-clip limit. Before a clip ships natively, its bytes are
added to the source bytes of every inline part already in the request, and
the clip is delivered only if the total stays within 14 MB. Those parts
include images (keyframes among them), PDFs, audio and any clip accepted
earlier. With nothing else attached, that reduces to the clip's own size.
The budget is in source bytes because inline data travels as base64 in a
JSON body, which costs four bytes per three, and Gemini rejects a request
over 20 MB. 14 MB of source encodes to ~18.7 MB, leaving headroom for the
prompt and the request envelope. 15 MB would encode to exactly 20.0 MB, with
nothing left over. A PDF that ends up sent as extracted text may still be
counted, which errs toward an unnecessary keyframe fallback rather than an
oversized request. Falling back is not an error: the clip goes as keyframes,
and a line naming the reason is logged.

Whichever mechanism applies, the metadata summary (duration, resolution,
codec, frame rate) is always folded into the prompt text.

> **ffmpeg is optional, and its absence is not symmetric.** Frame extraction
> shells out to ffmpeg at runtime. Without it a video attached to a
> frame-extraction provider yields the metadata summary and nothing visual —
> no error, just an empty `keyframes` array. Native delivery needs no ffmpeg
> at all, so on a machine without it Gemini still receives the whole clip.

#### Supported containers

`.mp4`, `.webm`, `.mov`, `.avi`, `.mkv`, `.mpeg`, `.flv`, `.wmv`, `.3gp` and
the other formats in the detector's video registry are all accepted for frame
extraction. Inline delivery is narrower — it is limited to the containers
Gemini reads directly (mp4, mpeg, mov, avi, flv, webm, wmv, 3gpp) — and a
container outside that set falls back to keyframes rather than being
re-encoded. Transcoding a long recording mid-request costs minutes of CPU for
a payload that would usually breach the inline ceiling anyway.

## Image Input

> **Security:** an image or file given as a URL is fetched only over HTTPS from
> a public host, with redirects re-checked per hop; one given as a path is read
> from anywhere unless `attachments.allowedRoots` is set. Both are controlled
> by the `attachments` constructor option — see
> [Attachment Security](/docs/features/attachment-security).

### Quick Start

**CLI:**

```bash
# Single image
npx @juspay/neurolink generate "Describe this interface" \
  --image ./designs/dashboard.png --provider google-ai

# Remote URL
npx @juspay/neurolink generate "Analyze this diagram" \
  --image https://example.com/architecture.png --provider openai

# Multiple images
npx @juspay/neurolink generate "Compare these screenshots" \
  --image ./before.png \
  --image ./after.png \
  --provider anthropic
```

**SDK:**

```typescript
import { readFileSync } from "node:fs";
import { NeuroLink } from "@juspay/neurolink";

const neurolink = new NeuroLink({ enableOrchestration: true });

const result = await neurolink.generate({
  input: {
    text: "Analyze these product screenshots",
    images: [
      readFileSync("./homepage.png"), // Local file as Buffer
      "https://example.com/chart.png", // Remote URL
    ],
  },
  provider: "google-ai",
});
```

### Image Formats Supported

**Accepted formats:**

- JPEG (`.jpg`, `.jpeg`)
- PNG (`.png`)
- GIF (`.gif`)
- WebP (`.webp`)
- AVIF (`.avif`) - detected from content (`avif`/`avis`/`avio` brands) as well as extension
- BMP (`.bmp`), TIFF (`.tif`, `.tiff`) - detected from content
- HEIC (`.heic`, `.heif`) - detected from HEIC/HEIF content brands as well as extension; unsupported provider formats still require PNG/JPEG conversion

The MIME type is sniffed from the buffer's magic bytes, not assumed from the filename. A buffer whose bytes match no known image format is labeled `application/octet-stream` (with a warning) rather than silently mislabeled as JPEG.

**Input methods:**

- **Buffer objects** - `readFileSync()` from Node.js
- **Local file paths** - Relative or absolute paths
- **HTTPS URLs** - Remote images (auto-downloaded)

### Image Alt Text (Accessibility)

NeuroLink supports alt text for images, improving accessibility and providing additional context to AI models.

```typescript
const result = await neurolink.generate({
  input: {
    text: "Compare these revenue charts",
    images: [
      {
        data: readFileSync("./q1-revenue.png"),
        altText: "Q1 2024 revenue chart showing 15% growth",
      },
      {
        data: "https://example.com/q2-revenue.png",
        altText: "Q2 2024 revenue chart showing 22% growth",
      },
    ],
  },
  provider: "openai",
});
```

**Alt text best practices:**

- Keep concise (under 125 characters ideal)
- Focus on key information the image conveys
- Alt text is automatically included as context in prompts

### Image Size Limits

**Provider-specific limits:**

- Most providers: ~20 MB per image
- Recommended: Resize images to < 2 MP for faster processing
- Token usage: ~7,000 tokens per image (varies by provider)

**Optimization tips:**

- Compress images before sending for large batches
- Use appropriate resolution (1920x1080 often sufficient)
- Pre-process images to reduce unnecessary detail

---

## PDF Document Input

### Quick Start

**CLI:**

```bash
# Auto-detect PDF
npx @juspay/neurolink generate "Summarize this report" \
  --file ./financial-report.pdf --provider vertex

# Explicit PDF
npx @juspay/neurolink generate "Extract key terms from contract" \
  --pdf ./contract.pdf --provider anthropic

# Multiple PDFs
npx @juspay/neurolink generate "Compare these documents" \
  --pdf ./version1.pdf \
  --pdf ./version2.pdf \
  --provider vertex
```

**SDK:**

```typescript
// Auto-detect (recommended)
await neurolink.generate({
  input: {
    text: "Analyze this document",
    files: ["./report.pdf", "./data.csv"], // Mixed file types
  },
  provider: "vertex",
});

// Explicit PDF
await neurolink.generate({
  input: {
    text: "Compare Q1 and Q2 reports",
    pdfFiles: ["./q1-report.pdf", "./q2-report.pdf"],
  },
  provider: "anthropic",
});
```

### PDF Processing Modes

**Provider-specific approaches:**

| Provider                          | Mode       | Token Usage           | Best For                 |
| --------------------------------- | ---------- | --------------------- | ------------------------ |
| **Vertex AI, Anthropic, Bedrock** | Native PDF | ~1,000 tokens/3 pages | Visual + text extraction |
| **Google AI Studio**              | Native PDF | ~1,000 tokens/3 pages | Large files (up to 2 GB) |
| **OpenAI, Azure**                 | Files API  | ~1,000 tokens/3 pages | Text-only mode optimal   |

**Visual vs. Text-only mode:**

- **Visual mode**: Preserves layout, tables, charts (~7,000 tokens/3 pages)
- **Text-only mode**: Extracts text content only (~1,000 tokens/3 pages)

### PDF Best Practices

- **Choose the right provider**: Vertex AI or Anthropic for best results
- **Check file size**: Most providers limit to 5 MB (AI Studio supports 2 GB)
- **Use streaming**: For large documents, streaming provides faster initial results
- **Combine with other files**: Mix PDFs with CSV data and images
- **Be specific in prompts**: "Extract all monetary values" vs. "Tell me about this PDF"
- **Set appropriate token limits**: Recommended 2000-8000 tokens for PDF analysis

---

## CSV/Spreadsheet Input

### Quick Start

**CLI:**

```bash
# Auto-detect CSV
npx @juspay/neurolink generate "Analyze sales trends" \
  --file ./sales_2024.csv

# Explicit CSV with options
npx @juspay/neurolink generate "Summarize data" \
  --csv ./data.csv \
  --csv-max-rows 500 \
  --csv-format raw
```

**SDK:**

```typescript
// Auto-detect (recommended)
await neurolink.generate({
  input: {
    text: "Analyze this sales data",
    files: ["./sales.csv"], // Auto-detected as CSV
  },
});

// Explicit CSV with options
await neurolink.generate({
  input: {
    text: "Compare quarterly data",
    csvFiles: ["./q1.csv", "./q2.csv"],
  },
  csvOptions: {
    maxRows: 1000,
    formatStyle: "json", // or "raw", "markdown"
  },
});
```

### CSV Format Options

**Three format styles:**

1. **Raw format** (default)
   - Best for large files
   - Minimal token usage
   - Preserves original CSV structure

   ```
   name,age,city
   Alice,30,NYC
   Bob,25,LA
   ```

2. **JSON format**
   - Structured data processing
   - Easier for AI to parse
   - Higher token usage

   ```json
   [
     { "name": "Alice", "age": 30, "city": "NYC" },
     { "name": "Bob", "age": 25, "city": "LA" }
   ]
   ```

3. **Markdown format**
   - Readable tables
   - Good for small datasets (<100 rows)
   - Moderate token usage
   ```markdown
   | name  | age | city |
   | ----- | --- | ---- |
   | Alice | 30  | NYC  |
   | Bob   | 25  | LA   |
   ```

### CSV Configuration

```typescript
const result = await neurolink.generate({
  input: {
    text: "Analyze customer data",
    csvFiles: ["./customers.csv"],
  },
  csvOptions: {
    maxRows: 1000, // Limit rows (default: 1000, max: 10000)
    formatStyle: "json", // Format: "raw" | "json" | "markdown"
    includeHeaders: true, // Include header row (default: true)
  },
});
```

### CSV Best Practices

- **Use raw format for large files** to minimize token usage
- **Use JSON format for structured processing** when AI needs to manipulate data
- **Limit to 1000 rows by default** (configurable up to 10,000)
- **Combine CSV with visualization images** for comprehensive analysis
- **Works across supported providers** (not just vision-capable models)

---

## Video Input

### SDK usage

```typescript
// Auto-detect: the same `files` array used for every other format
const result = await neurolink.generate({
  input: {
    text: "What happens in this clip, and what is said?",
    files: ["./demo.mp4"],
  },
  provider: "google-ai",
});

// Explicit: `videoFiles` is folded into `files` before detection runs
const result = await neurolink.generate({
  input: {
    text: "Summarise this recording",
    videoFiles: ["./standup.mp4"],
  },
  provider: "vertex",
});
```

### Frame-extraction options

`frames`, `quality` and `format` control the keyframes and do not change a clip sent natively. `transcribeAudio` does not look at the provider: on Gemini it still adds a transcript next to the audio the model hears, so set it for frame-path providers only.

```typescript
const result = await neurolink.generate({
  input: { text: "Describe each scene", files: ["./demo.mp4"] },
  provider: "openai",
  videoOptions: {
    frames: 16, // Keyframe budget. Clamped to the processor ceiling of 100.
    quality: 90, // Encoder quality 1-100. Default 80.
    format: "jpeg", // "jpeg" | "png". Default jpeg.
    // Transcribe the clip's speech and include it as text. Needs ffmpeg
    // and a speech-to-text engine; see below.
    transcribeAudio: true,
  },
});
```

Without an explicit `frames`, the interval is chosen from the clip's duration
— roughly every second for clips under 10s, widening to one frame a minute
for recordings over half an hour, always capped at 100 frames.

### CLI usage

```bash
# Auto-detect
neurolink generate "Describe this video" --file demo.mp4 --provider google-ai

# Explicit flag
neurolink generate "Summarise this" --video standup.mp4 --provider vertex

# Frame-extraction knobs
neurolink generate "Describe each scene" --file demo.mp4 \
  --provider openai --video-frames 16 --video-quality 90 --video-format jpeg
```

`--transcribe-audio` (or `videoOptions.transcribeAudio`) gives a frame-path
provider the clip's speech, which keyframes cannot carry. The audio track is
extracted with ffmpeg, transcribed by the configured speech-to-text engine
(the same selection as `neurolink.transcribe()`; see the
[transcribe guide](../features/transcribe.md)), and sent alongside the keyframes under a
`Spoken Audio (transcribed)` heading. Transcription is additive: when it cannot
run — the clip has no audio track, the speech-to-text backend is not
configured, the extracted audio is over the 25 MB limit, or extraction or the
transcription request fails — the request still succeeds with the keyframes and
metadata, and a `No transcript for <file>: <reason>` warning says which. A
Gemini provider does not need it while the clip is delivered natively, since
that includes the audio track; a clip that falls back to keyframes (over the
inline ceiling) loses its speech unless `--transcribe-audio` is set.

Embedded **subtitle tracks** are extracted separately and included whenever
they exist, with or without `transcribeAudio`.

### Asking which mechanism applies

The capability table is exported, so a caller can ask before sending — useful
for choosing a provider, or for budgeting.

```typescript
import {
  estimateVideoTokens,
  getVideoProviderConfig,
  supportsNativeVideo,
} from "@juspay/neurolink";

supportsNativeVideo("google-ai"); // true
supportsNativeVideo("openai"); // false
getVideoProviderConfig("nope"); // null — not described, not "takes frames"

// Duration drives the native price; frame count drives the other one.
estimateVideoTokens({ provider: "google-ai", durationSec: 60 }); // ~15,600
estimateVideoTokens({ provider: "openai", durationSec: 60, frameCount: 8 }); // ~2,000
```

### Best practices

- **Ask an audio question of a Gemini provider only.** Nothing on the frame
  path can hear the clip, so "what was said" has no answer there.
- **Keep clips under 14 MB when you want native delivery.** Re-encoding a
  screen recording at a lower bitrate usually gets a long clip under the
  ceiling without losing anything a model would read.
- **Raise `frames` rather than `quality` for detail over time.** Frames cost
  roughly 250 tokens each regardless of quality; more of them is what buys
  coverage of a clip where things change.
- **Lower `frames` for local runtimes.** Ollama and llama.cpp hold every
  frame in the same memory as the model; four is the practical default.

### Troubleshooting

| Symptom                                             | Cause                                                                                                                       | Fix                                                                    |
| --------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------- |
| Model describes the file but not its content        | No keyframes extracted — ffmpeg missing — and the provider takes frames                                                     | Install ffmpeg, or use a Gemini provider, which needs none             |
| `Sending keyframes instead of the clip` in the logs | The clip failed the inline gate; the reason is on the same line                                                             | Shorten or re-encode it, or accept the frames                          |
| Model cannot hear speech on a Gemini provider       | The clip exceeded the inline ceiling and fell back to frames                                                                | Get the source under 14 MB, or pass `--transcribe-audio`               |
| `--transcribe-audio` produced no transcript         | The `No transcript for` warning names the reason: no audio track, no speech-to-text backend configured, or audio over 25 MB | Configure an engine (see the transcribe guide), or split the recording |
| Only the first seconds of a long clip are described | The frame budget was hit before the end                                                                                     | Raise `frames`; the interval then spreads evenly across the whole clip |

---

## Combining Multiple Input Types

NeuroLink excels at combining different media types in a single request.

### Mixed Media Example

```typescript
const result = await neurolink.generate({
  input: {
    text: "Analyze this product launch: review the presentation, compare sales data, and assess the promotional materials",
    pdfFiles: ["./presentation.pdf"], // Slides
    csvFiles: ["./sales-data.csv"], // Numbers
    images: [
      readFileSync("./promo-banner.png"), // Marketing material
      "https://example.com/ad-campaign.jpg",
    ],
  },
  provider: "vertex", // Supports all input types
});
```

### Files Across Requests

Text and CSV files above 10 KiB, and larger files of a type NeuroLink does not recognize, are attached as a preview, and the model reads the rest through the file tools (`list_attached_files`, `read_file_section`, `search_in_file`, `extract_file_content`). All other files go into the request itself: attach them again when a later request needs them. This also applies to every file given as a URL or a data URI, whatever its type or size. A request sees its own files. To keep the previewed ones for the next request, pass the same `context.sessionId` and `context.userId`; without a `sessionId`, files belong to the one request, and requests with the same `sessionId` and no `userId` share theirs. A call that names neither takes both ids from `setToolContext()`, as they are when it starts; inside a running request, from that request. A call made inside a running request, for example by a worker, can read the files that request can read, unless it names another user than the request. If the request names no user, a call inside it that names one can read them too: name the user on the outer request to prevent that. Do not rely on `setToolContext()` on an instance that serves several users: pass both ids on every call.

The browser build cannot tell requests apart: there, all requests of a `NeuroLink` instance share its attached files, with or without ids. Use one instance per user.

```typescript
const context = { sessionId: "chat-1", userId: "user-1" };
await neurolink.generate({
  input: { text: "Summarize this log", files: ["./server.log"] },
  context,
});
await neurolink.generate({
  input: { text: "What happens after line 400?" },
  context,
});
```

#### Shared Sessions and Server Tools

When several people share a conversation, set `attachments: { shareInSession: true }` on the instance. The session id is then the only key: every caller who can send it, signed in or not, can read the session's files. Do not turn it on where callers can choose the session id.

`executeTool()` reads the files of the `sessionId` and `userId` in its `authContext`. On the server, `POST /api/tools/execute` and `POST /api/tools/:name/execute` read those of the signed-in user, in the session that `createSessionMiddleware()` sets. This needs `perUserAuth: true` in `registerAllRoutes()`, or `carryMiddlewareState: true` on the server. Ids in the request body do not count, and without a signed-in user they find no request's files. Callers that sign in with one shared key are one user there.

### Streaming with Multimodal

```typescript
const stream = await neurolink.stream({
  input: {
    text: "Analyze this floor plan and cost breakdown",
    images: ["./floor-plan.jpg"],
    csvFiles: ["./costs.csv"],
  },
  provider: "google-ai",
});

for await (const chunk of stream) {
  process.stdout.write(chunk.text ?? "");
}
```

### Batch with Multimodal (CLI)

The `batch` command supports `--image`, `--csv`, `--pdf`, and `--video`. The file(s) are attached **identically to every prompt** in the batch (a one-line notice is printed to **stderr**, unconditionally — it is not suppressed by `--quiet`, so it never corrupts `--format json` output written to stdout):

```bash
neurolink batch questions.txt --csv sales.csv --format json
```

> `--file` (auto-detect) is **not** available in `batch`, because it collides with the `<file>` positional (the prompts-list path). Use the explicit `--image` / `--csv` / `--pdf` / `--video` flags instead.

### File validation & troubleshooting (CLI)

Before any provider call, the CLI validates local file inputs across `generate`, `stream`, and `batch`:

- A path that points at a **directory**, doesn't exist, or can't be read (e.g. a permissions error) is rejected up front with a clear error and troubleshooting hints — no cryptic `EISDIR`/`EACCES` deep in processing. This also applies to the `batch` `<file>` prompts-list positional itself.
- A **large** file (images > 10 MB, CSV/PDF > 50 MB) prints a non-blocking warning to **stderr**. Like the batch attachment notice, this is unconditional — visible without `--debug` and regardless of `--quiet` — and never mixes into stdout, so `--format json` output stays valid JSON even when large-file warnings fire.

This runs even under `--dry-run` and without API keys configured.

---

## Configuration & Fine-tuning

### Image-Specific Options

```typescript
const result = await neurolink.generate({
  input: {
    text: "Analyze these screenshots",
    images: [
      {
        data: readFileSync("./screenshot.png"),
        altText: "Product dashboard showing KPIs",
      },
    ],
  },
  provider: "openai",
  maxTokens: 2000, // Increase for detailed image analysis
});
```

### PDF-Specific Options

```typescript
const result = await neurolink.generate({
  input: {
    text: "Extract financial data from this report",
    pdfFiles: ["./annual-report.pdf"],
  },
  provider: "vertex",
  maxTokens: 8000, // Large token budget for comprehensive extraction
});
```

### Regional Routing

Some providers require regional configuration for optimal performance:

```typescript
const result = await neurolink.generate({
  input: {
    text: "Analyze this document",
    pdfFiles: ["./contract.pdf"],
  },
  provider: "vertex",
  region: "us-central1", // Vertex AI region
});
```

---

## Best Practices

### General Guidelines

1. **Provide descriptive prompts** - Reference specific images/files by name
2. **Use alt text for accessibility** - Helps both AI and screen readers
3. **Combine analytics + evaluation** - Benchmark multimodal quality before production
4. **Cache remote assets locally** - Avoid repeated downloads for frequently used files
5. **Stream for user-facing apps** - Use `generate()` for structured JSON output

### Image Best Practices

- Provide short captions describing each image in the prompt
- Pre-compress large images to reduce processing time
- Use appropriate image formats (JPEG for photos, PNG for diagrams)
- Consider token limits when sending multiple images

### PDF Best Practices

- Choose providers with native PDF support (Vertex, Anthropic, Bedrock)
- Be specific about what you need extracted
- Use streaming for large documents
- Set appropriate `maxTokens` (2000-8000 recommended)

### CSV Best Practices

- Use raw format for large datasets
- Use JSON format when AI needs structured data manipulation
- Limit rows to avoid token exhaustion
- Combine with images for visual + numerical analysis

---

## Troubleshooting

### Common Issues

| Issue                                  | Solution                                                          |
| -------------------------------------- | ----------------------------------------------------------------- |
| **"Image not found"**                  | Check file paths are relative to CWD where CLI is invoked         |
| **"Provider does not support images"** | Switch to vision-capable provider (see matrix above)              |
| **"Error downloading image"**          | Ensure URL returns HTTP 200 and doesn't require authentication    |
| **"Large response latency"**           | Pre-compress images and reduce resolution to < 2 MP               |
| **"Streaming ends early"**             | Disable tools (`--disableTools`) to avoid tool call interruptions |
| **"PDF too large"**                    | Use Google AI Studio (2 GB limit) or split into smaller chunks    |
| **"CSV token overflow"**               | Reduce `maxRows` or use raw format instead of JSON/markdown       |

### Provider-Specific Issues

**OpenAI/Azure:**

- Images must be < 20 MB
- PDFs processed via Files API (may take longer)

**Google AI Studio/Vertex:**

- Best for large PDFs (AI Studio supports up to 2 GB)
- Gemini models have excellent visual reasoning

**Anthropic/Bedrock:**

- Claude excels at document understanding
- Strong visual and text analysis capabilities

**Ollama:**

- Use vision-capable models like `llava`, `bakllava`
- Local processing - no cloud API required

---

## Related Features

**Document Processing:**

- [File Processors Guide](file-processors.md) - Complete guide to 17+ file types (Excel, Word, JSON, YAML, XML, HTML, SVG, code, etc.)
- [Office Documents](office-documents.md) - DOCX, PPTX, XLSX for Bedrock, Vertex, Anthropic
- [PDF Support](pdf-support.md) - Detailed PDF processing guide
- [CSV Support](csv-support.md) - Advanced CSV processing techniques

**Q4 2025 Features:**

- [Guardrails Middleware](guardrails.md) - Content filtering for multimodal outputs
- [Auto Evaluation](auto-evaluation.md) - Quality scoring for vision-based responses

**Advanced Features:**

- [Audio Input](audio-input.md) - Transcription, analysis, and real-time voice
- [TTS Integration](tts.md) - Text-to-Speech audio output
- [Video Generation](video-generation.md) - AI-powered video creation
- [PPT Generation](ppt-generation.md) - AI-powered PowerPoint presentations

**Documentation:**

- [CLI Commands](../cli/commands.md) - CLI flags and options reference
- [SDK API Reference](../sdk/api-reference.md) - Complete API documentation
- [Troubleshooting](../troubleshooting.md) - Extended error catalog

---

## Examples & Recipes

### Example 1: Product Analysis

Analyze a product page with screenshot, description, and pricing data:

```typescript
const analysis = await neurolink.generate({
  input: {
    text: "Analyze this product: review the screenshot, pricing data, and provide recommendations",
    images: [readFileSync("./product-screenshot.png")],
    csvFiles: ["./pricing-tiers.csv"],
  },
  provider: "google-ai",
  maxTokens: 3000,
});
```

### Example 2: Document Comparison

Compare two versions of a contract:

```typescript
const comparison = await neurolink.generate({
  input: {
    text: "Compare these two contract versions and highlight key differences",
    pdfFiles: ["./contract-v1.pdf", "./contract-v2.pdf"],
  },
  provider: "anthropic",
  maxTokens: 5000,
});
```

### Example 3: Data Visualization Analysis

Analyze charts and underlying data together:

```typescript
const dataAnalysis = await neurolink.generate({
  input: {
    text: "Analyze these sales charts and verify against the raw data",
    images: [
      "https://example.com/q1-chart.png",
      "https://example.com/q2-chart.png",
    ],
    csvFiles: ["./sales-data.csv"],
  },
  provider: "vertex",
  enableAnalytics: true,
  enableEvaluation: true,
});
```

---

## Summary

NeuroLink's multimodal capabilities provide:

✅ **Universal input support** - Images, PDFs, CSV files
✅ **Provider flexibility** - Extensive provider compatibility matrix
✅ **Automatic format detection** - Smart file type recognition
✅ **Accessibility features** - Alt text support for images
✅ **Production-ready** - Battle-tested at enterprise scale
✅ **Developer-friendly** - Works seamlessly across CLI and SDK

**Next Steps:**

1. Review the [provider support matrix](#provider-support-matrix) to select the right provider
2. Try the [quick start examples](#quick-start) with your use case
3. Explore [advanced recipes](#examples--recipes) for complex scenarios
4. Check [troubleshooting](#troubleshooting) if you encounter issues
