// Development mock for the dashboard's Media routes, auto-loaded by dev/mock-api.mjs:
//   GET    /api/dashboard/media/providers   → DashboardMediaProviderInfo[]
//   POST   /api/dashboard/media/:mode       → DashboardMediaJob (queued)
//   GET    /api/dashboard/media/jobs        → DashboardPage<DashboardMediaJob> (?limit=&cursor=)
//   GET    /api/dashboard/media/jobs/:id    → DashboardMediaJob — advances queued → running → done on each poll
//   DELETE /api/dashboard/media/jobs/:id    → null
//   GET    /api/dashboard/media/files/:id   → the bytes of a finished job (served from this process)
// Shapes are the `DashboardMedia*` block of src/lib/types/dashboard.ts. Results are stand-ins: an image
// is an SVG drawn from the prompt, music is a synthesized WAV chord, video and avatar are the repo's
// test/fixtures/media/sample-clip.mp4, and a "pptx" is a text placeholder with the pptx MIME type.
// Every provider roster entry mirrors factories/mediaHandlerCatalog.ts and ImageGenProvider.
import { pageOf } from "./paging.mjs";
import { readFileSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const now = () => new Date().toISOString();
const JSON_TYPE = { "content-type": "application/json; charset=utf-8" };
const MODES = new Set(["image", "video", "music", "avatar", "ppt"]);

function sendData(res, data) {
  res.writeHead(200, JSON_TYPE);
  res.end(JSON.stringify({ data, metadata: { requestId: "mock-media", timestamp: now() } }));
  return true;
}
function sendError(res, status, code, message, details) {
  res.writeHead(status, JSON_TYPE);
  res.end(
    JSON.stringify({
      error: details === undefined ? { code, message } : { code, message, details },
      metadata: { requestId: "mock-media", timestamp: now() },
    }),
  );
  return true;
}

// ---------------------------------------------------------------------------------------------
// Roster — the media catalog's handlers per kind, plus ImageGenProvider; vertex has a key here.
// ---------------------------------------------------------------------------------------------
const P = (kind, id, name, configured, isDefault, models) => ({
  id,
  name,
  kind,
  configured,
  isDefault,
  ...(models ? { models } : {}),
});
const PROVIDERS = [
  P("image", "vertex", "Vertex (Imagen)", true, true, [
    "imagen-3.0-generate-001",
    "imagen-3.0-fast-generate-001",
  ]),
  P("image", "openai", "OpenAI (DALL·E / gpt-image)", false, false, ["dall-e-3", "gpt-image-1"]),
  P("image", "anthropic", "Anthropic", false, false),
  P("image", "bedrock", "Bedrock", false, false),
  P("video", "vertex", "Vertex (Veo)", true, true, [
    "veo-3.1-generate-001",
    "veo-3.1-fast-generate-001",
  ]),
  P("video", "kling", "Kling", false, false),
  P("video", "runway", "Runway", false, false),
  P("video", "replicate", "Replicate", false, false),
  P("music", "beatoven", "Beatoven", false, true),
  P("music", "replicate", "Replicate (MusicGen)", true, false),
  P("music", "elevenlabs-music", "ElevenLabs Music", false, false),
  P("music", "lyria", "Lyria", true, false),
  P("avatar", "d-id", "D-ID", false, true),
  P("avatar", "replicate", "Replicate (MuseTalk)", true, false),
  P("avatar", "heygen", "HeyGen", false, false),
  P("ppt", "anthropic", "Anthropic", true, true, ["claude-sonnet-5-5", "claude-haiku-5-5"]),
  P("ppt", "litellm", "LiteLLM", true, false, ["gpt-5.1", "gemini-3-pro"]),
  P("ppt", "vertex", "Vertex", true, false, ["gemini-3-pro"]),
];

// ---------------------------------------------------------------------------------------------
// Stand-in results
// ---------------------------------------------------------------------------------------------
const here = dirname(fileURLToPath(import.meta.url));
const SAMPLE_MP4 = join(here, "..", "..", "test", "fixtures", "media", "sample-clip.mp4");
const sampleVideo = existsSync(SAMPLE_MP4) ? readFileSync(SAMPLE_MP4) : null;

function hash(text) {
  let h = 2166136261;
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 16777619);
  return h >>> 0;
}

const esc = (s) =>
  s.replace(
    /[&<>"']/g,
    (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c],
  );

/** An SVG poster: a gradient seeded by the prompt, the prompt as a caption, at the asked aspect. */
function svgImage(prompt, aspect = "1:1") {
  const [aw, ah] = aspect.split(":").map(Number);
  const w = 1024;
  const h = Math.round((w * ah) / aw);
  const seed = hash(prompt);
  const hue = seed % 360;
  const hue2 = (hue + 40 + (seed % 60)) % 360;
  const words = prompt.split(/\s+/).slice(0, 12).join(" ");
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}">
<defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="hsl(${hue} 55% 45%)"/><stop offset="1" stop-color="hsl(${hue2} 60% 28%)"/></linearGradient></defs>
<rect width="${w}" height="${h}" fill="url(#g)"/>
<circle cx="${seed % w}" cy="${(seed >> 3) % h}" r="${120 + (seed % 160)}" fill="hsl(${hue2} 70% 70% / 0.35)"/>
<circle cx="${(seed >> 5) % w}" cy="${(seed >> 7) % h}" r="${80 + (seed % 120)}" fill="hsl(${hue} 70% 85% / 0.25)"/>
<text x="48" y="${h - 56}" font-family="Inter, system-ui, sans-serif" font-size="34" fill="white" opacity="0.92">${esc(words)}</text>
<text x="48" y="${h - 20}" font-family="Inter, system-ui, sans-serif" font-size="20" fill="white" opacity="0.6">mock · imagen-3.0-generate-001 · ${w}×${h}</text>
</svg>`;
}

/** A short WAV: three detuned sine partials with a slow envelope, seeded by the prompt. */
function wavChord(prompt, seconds) {
  const rate = 22050;
  const n = Math.floor(rate * seconds);
  const seed = hash(prompt);
  const root = 110 * Math.pow(2, (seed % 24) / 12);
  const data = Buffer.alloc(n * 2);
  for (let i = 0; i < n; i++) {
    const t = i / rate;
    const env = Math.min(1, t * 2) * Math.min(1, (seconds - t) * 2) * 0.6;
    const beat = 0.75 + 0.25 * Math.sin(2 * Math.PI * (seed % 3 === 0 ? 1.5 : 2) * t);
    const v =
      (Math.sin(2 * Math.PI * root * t) +
        0.6 * Math.sin(2 * Math.PI * root * 1.5 * t) +
        0.4 * Math.sin(2 * Math.PI * root * 2.01 * t)) *
      env *
      beat *
      0.3;
    data.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(v * 32767))), i * 2);
  }
  const header = Buffer.alloc(44);
  header.write("RIFF", 0);
  header.writeUInt32LE(36 + data.length, 4);
  header.write("WAVE", 8);
  header.write("fmt ", 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(rate, 24);
  header.writeUInt32LE(rate * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36);
  header.writeUInt32LE(data.length, 40);
  return Buffer.concat([header, data]);
}

const PPT_MIME = "application/vnd.openxmlformats-officedocument.presentationml.presentation";

/** Polls until done, per mode: how many GET /jobs/:id calls move the job from queued to done. */
const STEPS = { image: 3, video: 7, music: 4, avatar: 6, ppt: 5 };
const LATENCY = { image: 6_400, video: 94_000, music: 21_000, avatar: 48_000, ppt: 37_000 };

const files = new Map();
const jobs = new Map();
let seq = 1;

function defaultProvider(mode, wanted) {
  const roster = PROVIDERS.filter((p) => p.kind === mode);
  if (wanted) return roster.find((p) => p.id === wanted) ?? null;
  return (
    roster.find((p) => p.isDefault && p.configured) ?? roster.find((p) => p.configured) ?? null
  );
}

function finish(job) {
  const { mode, prompt, options } = job;
  const fileUrl = `/api/dashboard/media/files/${job.id}`;
  if (mode === "image") {
    const svg = svgImage(prompt, options.aspectRatio ?? "1:1");
    const [aw, ah] = (options.aspectRatio ?? "1:1").split(":").map(Number);
    const bytes = Buffer.from(svg, "utf8");
    files.set(job.id, { bytes, type: "image/svg+xml" });
    job.result = {
      url: `data:image/svg+xml;base64,${bytes.toString("base64")}`,
      mimeType: "image/svg+xml",
      fileName: `image-${job.id}.svg`,
      size: bytes.length,
      width: 1024,
      height: Math.round((1024 * ah) / aw),
    };
  } else if (mode === "video" || mode === "avatar") {
    if (!sampleVideo) {
      job.status = "failed";
      job.error =
        "mock: test/fixtures/media/sample-clip.mp4 is missing, no stand-in video to serve";
      return;
    }
    files.set(job.id, { bytes: sampleVideo, type: "video/mp4" });
    job.result = {
      url: fileUrl,
      mimeType: "video/mp4",
      fileName: `${mode}-${job.id}.mp4`,
      size: sampleVideo.length,
      width: options.resolution === "1080p" ? 1920 : 1280,
      height: options.resolution === "1080p" ? 1080 : 720,
      duration:
        mode === "video" ? (options.length ?? 8) : Math.max(3, Math.round(prompt.length / 14)),
    };
  } else if (mode === "music") {
    const seconds = Math.max(2, Math.min(12, Math.round((options.duration ?? 30) / 4)));
    const bytes = wavChord(prompt, seconds);
    files.set(job.id, { bytes, type: "audio/wav" });
    job.result = {
      url: fileUrl,
      mimeType: "audio/wav",
      fileName: `track-${job.id}.wav`,
      size: bytes.length,
      duration: seconds,
      metadata: {
        note: `the real handler returns ${options.format ?? "mp3"} at the asked ${options.duration ?? 30} s; the mock plays a short WAV chord`,
      },
    };
  } else if (mode === "ppt") {
    const text = `NeuroLink mock presentation\n\nTopic: ${prompt}\nSlides: ${options.pages}\nTheme: ${options.theme ?? "AI chose: modern"}\n\n(The real server writes a .pptx via pptxgenjs; this placeholder only carries the metadata.)\n`;
    const bytes = Buffer.from(text, "utf8");
    files.set(job.id, { bytes, type: PPT_MIME });
    job.result = {
      url: fileUrl,
      mimeType: PPT_MIME,
      fileName: `deck-${job.id}.pptx`,
      size: 184_320 + options.pages * 21_000,
      slides: options.pages,
      metadata: {
        theme: options.theme ?? "modern",
        audience: options.audience ?? "business",
        tone: options.tone ?? "professional",
        imageModel: options.generateAIImages === false ? "none" : "imagen-3.0-generate-001",
      },
    };
  }
  job.status = "done";
  job.progress = 100;
  job.finishedAt = now();
  job.latencyMs = LATENCY[mode] + (hash(prompt) % 4000);
}

/** Each poll moves the job one step; a prompt containing "fail" fails at the running stage. */
function advance(job) {
  if (job.status === "done" || job.status === "failed") return;
  job.polls += 1;
  const steps = STEPS[job.mode];
  if (job.status === "queued") {
    job.status = "running";
    job.startedAt = now();
    job.progress = Math.round(100 / (steps + 1));
    return;
  }
  if (/\bfail\b/i.test(job.prompt) && job.polls >= 2) {
    job.status = "failed";
    job.finishedAt = now();
    job.error =
      job.mode === "image"
        ? "Imagen refused the prompt: it matched a safety filter (code 400, `IMAGE_SAFETY`)"
        : `The ${job.provider} handler timed out after 5 minutes waiting for the job to finish`;
    return;
  }
  if (job.polls >= steps) {
    finish(job);
    return;
  }
  job.progress = Math.min(96, Math.round((100 * job.polls) / steps));
}

const isRecord = (v) => typeof v === "object" && v !== null && !Array.isArray(v);

function validate(mode, body) {
  const issues = [];
  if (!isRecord(body)) return ["body must be a JSON object"];
  if (body.mode !== mode) issues.push(`mode must be "${mode}"`);
  if (typeof body.prompt !== "string" || !body.prompt.trim()) issues.push("prompt is required");
  if (!isRecord(body.options)) issues.push("options must be an object");
  else {
    const o = body.options;
    if (mode === "video" && !isRecord(o.image)) issues.push("video needs options.image");
    if (mode === "avatar" && !isRecord(o.image)) issues.push("avatar needs options.image");
    if (mode === "ppt" && !(Number.isInteger(o.pages) && o.pages >= 5 && o.pages <= 50))
      issues.push("ppt.pages must be an integer between 5 and 50");
    for (const f of ["image", "audio"]) {
      if (isRecord(o[f]) && typeof o[f].base64 === "string" && o[f].base64.length > 12_000_000)
        issues.push(`options.${f} is over the 9 MB the mock accepts`);
    }
  }
  return issues;
}

/** The job as the wire reports it: no binaries echoed back, no poll counter. */
function wire(job) {
  const { polls: _polls, options, ...rest } = job;
  const slim = { ...options };
  for (const f of ["image", "audio"]) {
    if (isRecord(slim[f]))
      slim[f] = { name: slim[f].name, mimeType: slim[f].mimeType, size: slim[f].size, base64: "" };
  }
  return { ...rest, options: slim };
}

const PREFIX = "/api/dashboard/media";

export async function handle(req, res, url, body) {
  const pathname =
    url instanceof URL ? url.pathname : new URL(url ?? req.url ?? "/", "http://127.0.0.1").pathname;
  if (!pathname.startsWith(PREFIX)) return false;
  const rest = pathname.slice(PREFIX.length).split("/").filter(Boolean);

  if (rest[0] === "providers" && req.method === "GET") return sendData(res, PROVIDERS);

  if (rest[0] === "files" && rest[1] && req.method === "GET") {
    const file = files.get(rest[1]);
    if (!file) return sendError(res, 404, "MEDIA_NOT_FOUND", "No such file");
    res.writeHead(200, {
      "content-type": file.type,
      "content-length": file.bytes.length,
      "cache-control": "private, max-age=3600",
    });
    res.end(file.bytes);
    return true;
  }

  if (rest[0] === "jobs") {
    if (rest.length === 1 && req.method === "GET") {
      const list = [...jobs.values()].sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1));
      return sendData(res, pageOf(list.map(wire), url));
    }
    const job = rest[1] ? jobs.get(rest[1]) : undefined;
    if (!job) return sendError(res, 404, "MEDIA_NOT_FOUND", "No such job");
    if (req.method === "GET") {
      advance(job);
      return sendData(res, wire(job));
    }
    if (req.method === "DELETE") {
      jobs.delete(job.id);
      files.delete(job.id);
      return sendData(res, null);
    }
    return false;
  }

  if (MODES.has(rest[0]) && rest.length === 1 && req.method === "POST") {
    const mode = rest[0];
    const issues = validate(mode, body);
    if (issues.length)
      return sendError(res, 400, "VALIDATION_ERROR", "Invalid media request", issues);
    const provider = defaultProvider(mode, body.options.provider);
    if (!provider)
      return sendError(
        res,
        400,
        "MEDIA_PROVIDER_UNKNOWN",
        `No ${mode} provider named "${body.options.provider}"`,
      );
    if (!provider.configured)
      return sendError(
        res,
        400,
        "MEDIA_PROVIDER_UNCONFIGURED",
        `${provider.name} is not configured on this server — set its key and restart. Configured for ${mode}: ${
          PROVIDERS.filter((p) => p.kind === mode && p.configured)
            .map((p) => p.id)
            .join(", ") || "none"
        }.`,
      );
    const id = `job_${(seq++).toString(36)}${hash(body.prompt).toString(36).slice(0, 4)}`;
    const job = {
      id,
      userId: "g-1",
      mode,
      prompt: body.prompt.trim(),
      options: body.options,
      status: "queued",
      provider: provider.id,
      model: body.options.model ?? provider.models?.[0],
      createdAt: now(),
      polls: 0,
    };
    jobs.set(id, job);
    return sendData(res, wire(job));
  }

  return false;
}
