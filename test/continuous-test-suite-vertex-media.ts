#!/usr/bin/env tsx
/**
 * Continuous Test Suite — Vertex media generation (Gemini Omni video, Veo,
 * Gemini image, Lyria music) through `NeuroLink.generate()` and the exported
 * `LyriaMusic` handler from `dist/`.
 *
 * Offline: the Vertex API, AI Studio, Cloud Storage and the token endpoint are
 * one loopback server, which makes request bodies, error mappings, dropped
 * connections, stalled bodies, poll deadlines and cancellation deterministic.
 * Run: pnpm run test:vertex-media
 */
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import { createServer as createTlsServer } from "node:https";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { defineSuite, assert, Skip, tempDir } from "./helpers/harness.js";
import { assertDistFresh } from "./helpers/distFreshness.js";

assertDistFresh();

const { test, runSuite } = defineSuite("Vertex media (loopback)", {
  offline: true,
});

const PROJECT = "loopback-project";
const TOKEN = "loopback-access-token";
const OMNI_MODEL = "gemini-omni-1.2-flash";
const VEO_MODEL = "veo-3.1-generate-001";
const IMAGE_MODEL = "gemini-3-pro-image";
const LYRIA_KEY = "loopback-ai-studio-key";
const AUDIO_BYTES = Buffer.from("loopback-audio-bytes");
const INTERACTION_ID = "interaction-0001";
const VIDEO_BYTES = Buffer.from("loopback-mp4-bytes");
// 1x1 PNG.
const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
  "base64",
);

type Captured = {
  method: string;
  path: string;
  authorization: string | undefined;
  body: Record<string, unknown>;
};

/**
 * One answer: `hang` never answers, `reset` drops the connection, `stall`
 * sends the headers and the start of a body, then nothing.
 */
type Reply = {
  status: number;
  json?: unknown;
  raw?: Buffer;
  hang?: boolean;
  reset?: boolean;
  stall?: boolean;
};

const unset = (): Reply => ({ status: 500, json: {} });

/** What the stand-in answers; each test sets the handlers it needs. */
const standIn: {
  calls: Captured[];
  create: () => Reply;
  poll: () => Reply;
  /** `:generateContent`, for Gemini image and Lyria 3. */
  content: () => Reply;
  /** A Cloud Storage object or any other downloaded file. */
  download: () => Reply;
  veoCreate: () => Reply;
  veoPoll: () => Reply;
  /** `:predict`, for Lyria on Vertex. */
  predict: () => Reply;
} = {
  calls: [],
  create: unset,
  poll: unset,
  content: unset,
  download: () => ({ status: 200, raw: VIDEO_BYTES }),
  veoCreate: unset,
  veoPoll: unset,
  predict: unset,
};

const hanging = new Set<ServerResponse>();

function send(res: ServerResponse, reply: Reply): void {
  if (reply.reset) {
    res.socket?.destroy();
    return;
  }
  if (reply.hang || reply.stall) {
    hanging.add(res);
    res.on("close", () => hanging.delete(res));
    if (reply.stall) {
      res.writeHead(reply.status, { "content-type": "application/json" });
      res.write('{"id":');
    }
    return;
  }
  if (reply.raw) {
    res.writeHead(reply.status, { "content-type": "video/mp4" });
    res.end(reply.raw);
    return;
  }
  res.writeHead(reply.status, { "content-type": "application/json" });
  res.end(JSON.stringify(reply.json ?? {}));
}

function route(req: IncomingMessage, res: ServerResponse, text: string): void {
  const path = req.url ?? "";
  if (path.startsWith("/sts")) {
    send(res, {
      status: 200,
      json: {
        access_token: TOKEN,
        issued_token_type: "urn:ietf:params:oauth:token-type:access_token",
        token_type: "Bearer",
        expires_in: 3600,
      },
    });
    return;
  }
  let body: Record<string, unknown> = {};
  try {
    body = JSON.parse(text || "{}");
  } catch {
    // A non-JSON body is still a captured call.
  }
  standIn.calls.push({
    method: req.method ?? "",
    path,
    authorization: req.headers.authorization,
    body,
  });
  if (path.startsWith("/storage/v1/b/") || path.startsWith("/signed/")) {
    send(res, standIn.download());
  } else if (path.includes("/interactions/")) {
    send(res, standIn.poll());
  } else if (path.endsWith("/interactions")) {
    send(res, standIn.create());
  } else if (path.includes(":generateContent")) {
    send(res, standIn.content());
  } else if (path.endsWith(":predictLongRunning")) {
    send(res, standIn.veoCreate());
  } else if (path.endsWith(":fetchPredictOperation")) {
    send(res, standIn.veoPoll());
  } else if (path.endsWith(":predict")) {
    send(res, standIn.predict());
  } else {
    send(res, { status: 404, json: { error: { message: "no such route" } } });
  }
}

function onRequest(req: IncomingMessage, res: ServerResponse): void {
  const chunks: Buffer[] = [];
  req.on("data", (chunk: Buffer) => chunks.push(chunk));
  req.on("end", () => route(req, res, Buffer.concat(chunks).toString("utf8")));
}

const server = createServer(onRequest);
await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
const address = server.address();
const port = typeof address === "object" && address ? address.port : 0;
const origin = `http://127.0.0.1:${port}`;

// Credentials google-auth-library can exchange without leaving the machine.
const credentialDir = tempDir("vertex-media-");

/** An https copy of the stand-in on a throwaway certificate; undefined without openssl. */
async function startTlsStandIn(): Promise<
  { origin: string; close: () => Promise<void> } | undefined
> {
  const keyFile = join(credentialDir, "tls-key.pem");
  const certFile = join(credentialDir, "tls-cert.pem");
  try {
    execFileSync(
      "openssl",
      [
        ...["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1"],
        ...["-subj", "/CN=localhost", "-keyout", keyFile, "-out", certFile],
      ],
      { stdio: "ignore" },
    );
  } catch {
    return undefined;
  }
  const tlsServer = createTlsServer(
    { key: readFileSync(keyFile), cert: readFileSync(certFile) },
    onRequest,
  );
  await new Promise<void>((resolve) =>
    tlsServer.listen(0, "127.0.0.1", resolve),
  );
  const tlsPort = (tlsServer.address() as AddressInfo).port;
  return {
    origin: `https://127.0.0.1:${tlsPort}`,
    close: () =>
      new Promise<void>((resolve) => {
        tlsServer.closeAllConnections();
        tlsServer.close(() => resolve());
      }),
  };
}
const subjectTokenFile = join(credentialDir, "subject-token.txt");
const credentialFile = join(credentialDir, "credentials.json");
writeFileSync(subjectTokenFile, "loopback-subject-token");
writeFileSync(
  credentialFile,
  JSON.stringify({
    type: "external_account",
    audience:
      "//iam.googleapis.com/projects/1/locations/global/workloadIdentityPools/pool/providers/provider",
    subject_token_type: "urn:ietf:params:oauth:token-type:jwt",
    token_url: `${origin}/sts`,
    credential_source: { file: subjectTokenFile },
  }),
);

for (const name of [
  "GOOGLE_APPLICATION_CREDENTIALS_NEUROLINK",
  "GOOGLE_SERVICE_ACCOUNT_KEY",
  "GOOGLE_AUTH_CLIENT_EMAIL",
  "GOOGLE_AUTH_PRIVATE_KEY",
  "GOOGLE_VERTEX_API_KEY",
  "GOOGLE_VERTEX_OMNI_LOCATION",
  "GOOGLE_VERTEX_LOCATION",
  "GOOGLE_CLOUD_LOCATION",
  "GOOGLE_CLOUD_PROJECT",
  "GOOGLE_CLOUD_PROJECT_ID",
  "VERTEX_PROJECT_ID",
  "GOOGLE_AI_LYRIA_API_KEY",
  "GOOGLE_API_KEY",
  "GOOGLE_AI_API_KEY",
  "GEMINI_API_KEY",
  "LYRIA_MODEL",
  "LYRIA_VERTEX_MODEL",
  "LYRIA_VERTEX_LOCATION",
  "HTTPS_PROXY",
  "HTTP_PROXY",
  "https_proxy",
  "http_proxy",
  "ALL_PROXY",
]) {
  delete process.env[name];
}
process.env.GOOGLE_APPLICATION_CREDENTIALS = credentialFile;
process.env.GOOGLE_VERTEX_PROJECT = PROJECT;
process.env.GOOGLE_VERTEX_BASE_URL = origin;
process.env.STORAGE_EMULATOR_HOST = `127.0.0.1:${port}`;
process.env.LYRIA_BASE_URL = `${origin}/v1beta`;

const { NeuroLink, LyriaMusic } = await import("../dist/index.js");

type VideoOptions = Record<string, unknown>;

function reset(): void {
  standIn.calls.length = 0;
  standIn.download = () => ({ status: 200, raw: VIDEO_BYTES });
}

/** Run `run` with these environment variables set, then restore the old values. */
async function withEnv<T>(
  vars: Record<string, string>,
  run: () => Promise<T>,
): Promise<T> {
  const before = Object.keys(vars).map(
    (name) => [name, process.env[name]] as const,
  );
  Object.assign(process.env, vars);
  try {
    return await run();
  } finally {
    for (const [name, value] of before) {
      if (value === undefined) {
        delete process.env[name];
      } else {
        process.env[name] = value;
      }
    }
  }
}

/** A completed interaction whose video is at `uri` instead of inline. */
function completedAt(uri: string): Reply {
  return {
    status: 200,
    json: {
      id: INTERACTION_ID,
      status: "completed",
      steps: [
        {
          type: "model_output",
          content: [{ type: "video", mime_type: "video/mp4", uri }],
        },
      ],
    },
  };
}

function pollCount(): number {
  return standIn.calls.filter(
    (call) => call.method === "GET" && call.path.includes("/interactions/"),
  ).length;
}

function createCount(): number {
  return standIn.calls.filter(
    (call) => call.method === "POST" && call.path.endsWith("/interactions"),
  ).length;
}

function completed(extra: Record<string, unknown> = {}): Reply {
  return {
    status: 200,
    json: {
      id: INTERACTION_ID,
      status: "completed",
      steps: [
        {
          type: "model_output",
          content: [
            {
              type: "video",
              mime_type: "video/mp4",
              data: VIDEO_BYTES.toString("base64"),
            },
          ],
        },
      ],
      usage: { total_input_tokens: 100, total_output_tokens: 57_920 },
      ...extra,
    },
  };
}

function inProgress(): Reply {
  return { status: 200, json: { id: INTERACTION_ID, status: "in_progress" } };
}

function generateVideo(
  video: VideoOptions,
  extra: Record<string, unknown> = {},
) {
  return new NeuroLink().generate({
    input: { text: "A paper boat drifting down a rain gutter" },
    provider: "vertex",
    output: { mode: "video", video: { model: OMNI_MODEL, ...video } },
    ...extra,
  });
}

/** Every `code` and message along an error's cause chain, joined. */
function errorText(error: unknown): string {
  const parts: string[] = [];
  let current: unknown = error;
  for (let depth = 0; depth < 6 && current; depth++) {
    const record = current as {
      code?: unknown;
      message?: unknown;
      cause?: unknown;
      originalError?: unknown;
    };
    parts.push(String(record.code ?? ""), String(record.message ?? ""));
    current = record.cause ?? record.originalError;
  }
  return parts.join(" | ");
}

async function failureOf(run: () => Promise<unknown>): Promise<string> {
  try {
    await run();
  } catch (error) {
    return errorText(error);
  }
  return "";
}

function createCall(): Captured | undefined {
  return standIn.calls.find(
    (call) => call.method === "POST" && call.path.endsWith("/interactions"),
  );
}

function sentText(call: Captured | undefined): string {
  const input = (call?.body.input ?? []) as Array<{
    type?: string;
    text?: string;
  }>;
  return input.find((item) => item.type === "text")?.text ?? "";
}

await test("Omni text-to-video: create, one poll, inline bytes, usage and cost", async () => {
  reset();
  standIn.create = inProgress;
  standIn.poll = () => completed();
  // A short budget keeps the wait before the first poll short.
  const result = await generateVideo(
    { resolution: "720p", length: 5, aspectRatio: "9:16", seed: 7 },
    { timeout: 8_000 },
  );

  const create = createCall();
  assert(create !== undefined, "no interaction was created");
  assert(
    create?.path ===
      `/v1beta1/projects/${PROJECT}/locations/global/interactions`,
    "the create call did not go to the global interactions collection",
  );
  assert(
    create?.authorization === `Bearer ${TOKEN}`,
    "the create call did not carry the exchanged access token",
  );
  const body = create?.body ?? {};
  const format = (body.response_format as Array<Record<string, unknown>>)?.[0];
  const config = body.generation_config as
    | { seed?: number; video_config?: { task?: string } }
    | undefined;
  assert(body.model === OMNI_MODEL, "the body does not name the Omni model");
  assert(
    body.background === true && body.store === true,
    "the interaction is not stored and run in the background",
  );
  assert(
    format?.type === "video" &&
      format.delivery === "inline" &&
      format.resolution === "720p" &&
      format.duration === "5s" &&
      format.aspect_ratio === "9:16",
    "response_format does not carry the requested resolution, duration and aspect ratio",
  );
  assert(
    config?.video_config?.task === "text_to_video" && config.seed === 7,
    "generation_config lacks the text_to_video task or the seed",
  );
  assert(
    standIn.calls.some(
      (call) =>
        call.method === "GET" &&
        call.path.endsWith(`/interactions/${INTERACTION_ID}`),
    ),
    "the interaction was never polled",
  );

  const video = result.video;
  assert(
    Buffer.isBuffer(video?.data) && video.data.equals(VIDEO_BYTES),
    "the returned video bytes are not the ones the stand-in served",
  );
  assert(
    video?.metadata?.interactionId === INTERACTION_ID,
    "the result does not carry the interaction id",
  );
  assert(
    video?.metadata?.tokenUsage?.output === 57_920 &&
      result.usage?.output === 57_920,
    "the provider's token usage did not reach the result",
  );
  // 100 input at $1.50/M + 57,920 output at $12/M, from the pricing table.
  const cost = video?.metadata?.estimatedCostUsd ?? 0;
  assert(
    Math.abs(cost - 0.69519) < 0.0001,
    "the estimated cost is not the pricing table's rate for the reported tokens",
  );
});

await test("Omni Cloud Storage delivery: the gs:// result is downloaded with the token", async () => {
  reset();
  standIn.create = () => ({
    status: 200,
    json: {
      id: INTERACTION_ID,
      status: "completed",
      steps: [
        {
          type: "model_output",
          content: [
            {
              type: "video",
              mime_type: "video/mp4",
              uri: "gs://loopback-bucket/out/clip one.mp4",
            },
          ],
        },
      ],
    },
  });
  const result = await generateVideo({
    outputGcsUri: "gs://loopback-bucket/out/",
  });

  const format = (
    createCall()?.body.response_format as Array<Record<string, unknown>>
  )?.[0];
  assert(
    format?.delivery === "uri" &&
      format.gcs_uri === "gs://loopback-bucket/out/",
    "response_format does not ask for delivery to the Cloud Storage prefix",
  );
  const download = standIn.calls.find((call) =>
    call.path.startsWith("/storage/v1/b/"),
  );
  assert(
    download?.path ===
      "/storage/v1/b/loopback-bucket/o/out%2Fclip%20one.mp4?alt=media",
    "the object was not read through the Cloud Storage JSON API path",
  );
  assert(
    download?.authorization === `Bearer ${TOKEN}`,
    "the download did not carry the access token",
  );
  assert(
    Buffer.isBuffer(result.video?.data) &&
      result.video.data.equals(VIDEO_BYTES),
    "the downloaded bytes are not the stored object's",
  );
  assert(
    result.video?.metadata?.outputUri ===
      "gs://loopback-bucket/out/clip one.mp4",
    "the result does not name the Cloud Storage object",
  );
});

await test("Omni rejects an outputGcsUri that is not a gs:// URI before any request", async () => {
  reset();
  const failure = await failureOf(() =>
    generateVideo({ outputGcsUri: "https://example.com/out/" }),
  );
  assert(
    failure.includes("VIDEO_INVALID_INPUT"),
    "a non-gs:// outputGcsUri was not refused as invalid input",
  );
  assert(createCall() === undefined, "a request was sent for invalid input");
});

await test("Omni first frame plus a reference image: neutral role sentence, no task", async () => {
  reset();
  standIn.create = () => completed();
  await generateVideo(
    { referenceImages: [PNG], audio: false },
    {
      input: {
        text: "The boat reaches the drain",
        images: [PNG],
      },
    },
  );
  const create = createCall();
  const text = sentText(create);
  assert(
    text.includes("Image 1 is the first frame of the video.") &&
      text.includes(
        "Image 2 is a reference image for subjects to keep consistent.",
      ),
    "the prompt does not say which image is the first frame and which the reference",
  );
  assert(
    text.includes("Audio: silent."),
    "audio: false did not add the silent-audio sentence",
  );
  const images = (
    (create?.body.input ?? []) as Array<{ type?: string }>
  ).filter((item) => item.type === "image");
  assert(
    images.length === 2,
    "the first frame and the reference were not sent",
  );
  const config = create?.body.generation_config as
    | { video_config?: unknown }
    | undefined;
  assert(
    config?.video_config === undefined,
    "a task was set for a first-frame plus reference request",
  );
});

const ERROR_CASES: Array<{
  name: string;
  reply: Reply;
  want: string;
  not?: string;
}> = [
  {
    name: "403 naming a quota project is a credentials error, not a quota one",
    reply: {
      status: 403,
      json: {
        error: {
          status: "PERMISSION_DENIED",
          message: "The API requires a quota project, which is not set.",
        },
      },
    },
    want: "VIDEO_PROVIDER_NOT_CONFIGURED",
    not: "VIDEO_QUOTA_EXCEEDED",
  },
  {
    name: "429 is a quota error",
    reply: {
      status: 429,
      json: { error: { status: "RESOURCE_EXHAUSTED", message: "slow down" } },
    },
    want: "VIDEO_QUOTA_EXCEEDED",
  },
  {
    name: "404 on create is a model-not-available error",
    reply: {
      status: 404,
      json: { error: { status: "NOT_FOUND", message: "Publisher model" } },
    },
    want: "VIDEO_MODEL_NOT_AVAILABLE",
  },
  {
    name: "400 naming the safety filters is a safety block",
    reply: {
      status: 400,
      json: {
        error: { message: "The prompt was rejected by the safety filters." },
      },
    },
    want: "VIDEO_SAFETY_BLOCKED",
  },
  {
    name: "400 that only says 'blocked' is not a safety block",
    reply: {
      status: 400,
      json: { error: { message: "Request blocked by organization policy." } },
    },
    want: "VIDEO_GENERATION_FAILED",
    not: "VIDEO_SAFETY_BLOCKED",
  },
];

for (const { name, reply, want, not } of ERROR_CASES) {
  await test(`Omni error mapping: ${name}`, async () => {
    reset();
    standIn.create = () => reply;
    const failure = await failureOf(() => generateVideo({}));
    assert(failure !== "", "generate() resolved for a failing create call");
    assert(
      failure.includes(want),
      `the error is not ${want} (see the stand-in reply for this case)`,
    );
    assert(
      not === undefined || !failure.includes(not),
      `the error was classified as ${not ?? ""}`,
    );
  });
}

await test("Omni poll 404 names the interaction, not the model", async () => {
  reset();
  standIn.create = inProgress;
  standIn.poll = () => ({
    status: 404,
    json: { error: { status: "NOT_FOUND", message: "not found" } },
  });
  const failure = await failureOf(() => generateVideo({}, { timeout: 8_000 }));
  assert(
    failure.includes("VIDEO_GENERATION_FAILED") &&
      failure.includes(INTERACTION_ID) &&
      !failure.includes("VIDEO_MODEL_NOT_AVAILABLE"),
    "a 404 on a poll was not reported as a missing interaction",
  );
});

await test("Omni poll deadline: POLL_TIMEOUT with the interaction id reaches the caller", async () => {
  reset();
  standIn.create = inProgress;
  standIn.poll = inProgress;
  const startedAt = Date.now();
  const failure = await failureOf(() => generateVideo({}, { timeout: 3_000 }));
  const elapsed = Date.now() - startedAt;
  assert(
    failure.includes("VIDEO_POLL_TIMEOUT"),
    "the handler's poll timeout was not the error the caller received",
  );
  assert(
    failure.includes(INTERACTION_ID),
    "the timeout error does not name the interaction still running",
  );
  assert(
    standIn.calls.filter((call) => call.method === "POST").length === 1,
    "a timed-out clip was submitted again",
  );
  assert(elapsed < 3_000 + 2_000, "the call ran well past its timeout");
});

await test("Omni caller abort settles the call during the poll wait", async () => {
  reset();
  standIn.create = inProgress;
  standIn.poll = inProgress;
  const controller = new AbortController();
  const startedAt = Date.now();
  setTimeout(() => controller.abort(), 400);
  const failure = await failureOf(() =>
    generateVideo({}, { abortSignal: controller.signal }),
  );
  assert(failure !== "", "generate() resolved after the caller aborted");
  assert(
    Date.now() - startedAt < 4_000,
    "the abort did not end the call before the first poll",
  );
});

await test("Veo refuses an edit request instead of generating a new clip", async () => {
  reset();
  const failure = await failureOf(() =>
    new NeuroLink().generate({
      input: { text: "Make it night", images: [PNG] },
      provider: "vertex",
      output: {
        mode: "video",
        video: {
          model: "veo-3.1-generate-001",
          edit: { task: "edit", interactionId: INTERACTION_ID },
        },
      },
    }),
  );
  assert(
    failure.includes("VIDEO_INVALID_INPUT") &&
      failure.includes("output.video.edit"),
    "an edit request on a Veo model was not refused by name",
  );
  assert(
    !standIn.calls.some((call) => call.path.includes(":predictLongRunning")),
    "a Veo request was sent for an option Veo cannot honour",
  );
});

function imageReply(): Reply {
  return {
    status: 200,
    json: {
      candidates: [
        {
          content: {
            role: "model",
            parts: [
              {
                inlineData: {
                  mimeType: "image/png",
                  data: PNG.toString("base64"),
                },
              },
            ],
          },
          finishReason: "STOP",
        },
      ],
    },
  };
}

await test("Vertex image generation sends the top-level aspectRatio", async () => {
  reset();
  standIn.content = imageReply;
  const result = await new NeuroLink().generate({
    input: { text: "A lighthouse at dusk" },
    provider: "vertex",
    model: IMAGE_MODEL,
    aspectRatio: "9:16",
    disableTools: true,
  });
  const call = standIn.calls.find((entry) =>
    entry.path.endsWith(`/models/${IMAGE_MODEL}:generateContent`),
  );
  assert(call !== undefined, "no image request reached the GA model id");
  assert(
    call?.authorization === `Bearer ${TOKEN}`,
    "the image request did not carry the access token",
  );
  const config = call?.body.generation_config as
    | { image_config?: { aspect_ratio?: string } }
    | undefined;
  assert(
    config?.image_config?.aspect_ratio === "9:16",
    "generation_config.image_config.aspect_ratio is not the caller's aspectRatio",
  );
  assert(
    typeof result.imageOutput?.base64 === "string" &&
      result.imageOutput.base64.length > 0,
    "the generated image did not reach the result",
  );
});

await test("Vertex image generation without aspectRatio sends no image_config", async () => {
  reset();
  standIn.content = imageReply;
  await new NeuroLink().generate({
    input: { text: "A lighthouse at dusk" },
    provider: "vertex",
    model: IMAGE_MODEL,
    disableTools: true,
  });
  const call = standIn.calls.find((entry) =>
    entry.path.endsWith(":generateContent"),
  );
  const config = call?.body.generation_config as
    | { image_config?: unknown }
    | undefined;
  assert(call !== undefined, "no image request was sent");
  assert(
    config?.image_config === undefined,
    "an image_config was sent although no aspect ratio was asked for",
  );
});

await test("Vertex image generation honours the request timeout", async () => {
  reset();
  standIn.content = () => ({ status: 200, hang: true });
  const startedAt = Date.now();
  const failure = await failureOf(() =>
    new NeuroLink().generate({
      input: { text: "A lighthouse at dusk" },
      provider: "vertex",
      model: IMAGE_MODEL,
      timeout: 1_500,
      disableTools: true,
    }),
  );
  const elapsed = Date.now() - startedAt;
  assert(
    failure !== "",
    "generate() resolved although the request never answered",
  );
  assert(
    /timed out|timeout/i.test(failure),
    "the failure is not reported as a timeout",
  );
  assert(
    elapsed < 20_000,
    "the request ran far past its 1.5 s timeout (the old fixed bound was 120 s)",
  );
});

/** Answers in order; the last one repeats. */
function sequence(...replies: Reply[]): () => Reply {
  let index = 0;
  return () => replies[Math.min(index++, replies.length - 1)];
}

await test("Omni poll survives a dropped connection and a 503", async () => {
  reset();
  standIn.create = inProgress;
  standIn.poll = sequence(
    { status: 200, reset: true },
    { status: 503, json: { error: { message: "backend unavailable" } } },
    completed(),
  );
  const result = await generateVideo({}, { timeout: 8_000 });
  assert(
    Buffer.isBuffer(result.video?.data) &&
      result.video.data.equals(VIDEO_BYTES),
    "the clip was not returned after two transient poll failures",
  );
  assert(pollCount() === 3, "the poll was not retried once per failure");
  assert(createCount() === 1, "a poll failure submitted the clip again");
});

await test("Omni poll that keeps failing ends with the interaction id", async () => {
  reset();
  standIn.create = inProgress;
  standIn.poll = () => ({ status: 200, reset: true });
  const failure = await failureOf(() => generateVideo({}, { timeout: 2_000 }));
  assert(
    failure.includes("VIDEO_POLL_TIMEOUT") && failure.includes(INTERACTION_ID),
    "the final error does not name the interaction still running",
  );
  assert(
    failure.includes("The last poll failed"),
    "the final error does not say the polls were failing",
  );
  assert(pollCount() > 1, "the failing poll was not retried within the budget");
  assert(createCount() === 1, "a poll failure submitted the clip again");
});

await test("Omni poll whose body stalls is cut off by the request timeout", async () => {
  reset();
  standIn.create = inProgress;
  standIn.poll = () => ({ status: 200, stall: true });
  const startedAt = Date.now();
  const failure = await failureOf(() => generateVideo({}, { timeout: 5_000 }));
  assert(
    failure.includes("VIDEO_POLL_TIMEOUT") && failure.includes(INTERACTION_ID),
    "a stalled poll body did not end in the handler's own timeout error",
  );
  assert(
    failure.includes("request timed out"),
    "the stalled body was not reported as a request timeout",
  );
  assert(Date.now() - startedAt < 7_000, "the stalled body outlived the call");
});

await test("Omni download whose body stalls is cut off by the request timeout", async () => {
  reset();
  standIn.create = () => completedAt("gs://loopback-bucket/out/clip.mp4");
  standIn.download = () => ({ status: 200, stall: true });
  const startedAt = Date.now();
  const failure = await failureOf(() =>
    generateVideo(
      { outputGcsUri: "gs://loopback-bucket/out/" },
      { timeout: 5_000 },
    ),
  );
  assert(
    failure.includes("request timed out") && failure.includes(INTERACTION_ID),
    "a stalled download did not end in a request timeout naming the interaction",
  );
  assert(Date.now() - startedAt < 7_000, "the stalled body outlived the call");
});

await test("Omni reply that only mentions safety in its text is not a safety block", async () => {
  reset();
  standIn.create = () => ({
    status: 200,
    json: {
      id: INTERACTION_ID,
      status: "completed",
      steps: [
        {
          type: "model_output",
          content: [
            {
              type: "text",
              text: "Here is a storyboard that follows road safety rules.",
            },
          ],
        },
      ],
    },
  });
  const failure = await failureOf(() => generateVideo({}));
  assert(
    failure.includes("VIDEO_GENERATION_FAILED"),
    "a completed interaction with no video was not a generation failure",
  );
  assert(
    !failure.includes("VIDEO_SAFETY_BLOCKED"),
    "model text that mentions safety was classified as a safety block",
  );
});

await test("Omni interaction error naming the safety filters is a safety block", async () => {
  reset();
  standIn.create = () => ({
    status: 200,
    json: {
      id: INTERACTION_ID,
      status: "failed",
      error: {
        status: "FAILED_PRECONDITION",
        message: "The output was blocked by the safety filters.",
      },
    },
  });
  const failure = await failureOf(() => generateVideo({}));
  assert(
    failure.includes("VIDEO_SAFETY_BLOCKED"),
    "an interaction error naming the safety filters was not a safety block",
  );
});

await test("Omni non-Google https result is downloaded without the access token", async () => {
  const tls = await startTlsStandIn();
  if (!tls) {
    throw new Skip("openssl is not available to make a loopback certificate");
  }
  reset();
  standIn.create = () => completedAt(`${tls.origin}/signed/clip.mp4`);
  try {
    const result = await withEnv({ NODE_TLS_REJECT_UNAUTHORIZED: "0" }, () =>
      generateVideo({}),
    );
    const download = standIn.calls.find((call) =>
      call.path.startsWith("/signed/"),
    );
    assert(download !== undefined, "the https result was never downloaded");
    assert(
      download?.authorization === undefined,
      "the access token was sent to a host that is not Google's",
    );
    assert(
      Buffer.isBuffer(result.video?.data) &&
        result.video.data.equals(VIDEO_BYTES),
      "the downloaded bytes are not the ones the https host served",
    );
  } finally {
    await tls.close();
  }
});

type SentContent = {
  type?: string;
  text?: string;
  uri?: string;
  data?: string;
  mime_type?: string;
  content?: SentContent[];
};

function sentBody(): {
  input: SentContent[];
  format: Record<string, unknown>;
  task: string | undefined;
  previous: unknown;
} {
  const body = createCall()?.body ?? {};
  const config = body.generation_config as
    | { video_config?: { task?: string } }
    | undefined;
  return {
    input: (body.input ?? []) as SentContent[],
    format: (body.response_format as Array<Record<string, unknown>>)?.[0] ?? {},
    task: config?.video_config?.task,
    previous: body.previous_interaction_id,
  };
}

await test("Omni edit by interaction id: a follow-up turn with no explicit task", async () => {
  reset();
  standIn.create = () => completed();
  const result = await generateVideo(
    { edit: { task: "edit", interactionId: "interaction-0000" } },
    { input: { text: "Make it night" } },
  );
  const { input, task, previous } = sentBody();
  assert(
    previous === "interaction-0000",
    "the earlier interaction was not named as previous_interaction_id",
  );
  assert(
    input.length === 1 &&
      input[0].type === "user_input" &&
      input[0].content?.length === 1 &&
      input[0].content[0].text === "Make it night",
    "the change was not sent as one user_input step holding the prompt",
  );
  assert(task === undefined, "a task was sent alongside a follow-up edit");
  assert(
    result.video?.metadata?.task === "edit",
    "the result does not report the edit task",
  );
});

await test("Omni extend from a video URI: source clip, added seconds and task", async () => {
  reset();
  standIn.create = () => completed();
  await generateVideo(
    {
      length: 5,
      edit: { task: "extend", videoUri: "gs://loopback-bucket/in/clip.mov" },
    },
    { input: { text: "The boat sails on" } },
  );
  const { input, format, task, previous } = sentBody();
  const video = input.find((item) => item.type === "video");
  assert(previous === undefined, "a URI source was sent as a follow-up turn");
  assert(
    input[0]?.type === "text" && input[0].text === "The boat sails on",
    "the prompt is not the first input item",
  );
  assert(
    video?.uri === "gs://loopback-bucket/in/clip.mov" &&
      video.mime_type === "video/quicktime",
    "the source clip URI and its container type were not sent",
  );
  assert(
    format.duration === "5s",
    "the seconds to add were not sent as duration",
  );
  assert(task === "extend", "the extend task was not sent");
});

await test("Omni upscale of inline bytes: no text, 1080p by default", async () => {
  reset();
  standIn.create = () => completed();
  const clip = Buffer.concat([
    Buffer.from([0, 0, 0, 24]),
    Buffer.from("ftypisom", "ascii"),
    Buffer.alloc(12),
  ]);
  await generateVideo(
    { edit: { task: "upscale", video: clip } },
    { input: { text: "ignored for an upscale" } },
  );
  const { input, format, task } = sentBody();
  assert(
    input.length === 1 &&
      input[0].type === "video" &&
      input[0].data === clip.toString("base64") &&
      input[0].mime_type === "video/mp4",
    "the clip was not the only input item, inline as video/mp4",
  );
  assert(
    format.resolution === "1080p",
    "an upscale without a resolution did not ask for 1080p",
  );
  assert(task === "upscale", "the upscale task was not sent");
});

await test("Veo first and last frame: both images reach :predictLongRunning", async () => {
  reset();
  standIn.veoCreate = () => ({
    status: 200,
    json: { name: "operations/loopback-op" },
  });
  standIn.veoPoll = () => ({
    status: 200,
    json: {
      done: true,
      response: {
        videos: [{ bytesBase64Encoded: VIDEO_BYTES.toString("base64") }],
      },
    },
  });
  const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0, 0]);
  const result = await new NeuroLink().generate({
    input: { text: "The boat reaches the sea", images: [PNG] },
    provider: "vertex",
    output: { mode: "video", video: { model: VEO_MODEL, lastFrame: jpeg } },
  });
  const create = standIn.calls.find((call) =>
    call.path.endsWith(":predictLongRunning"),
  );
  const pathPattern = new RegExp(
    `^/v1/projects/${PROJECT}/locations/[a-z0-9-]+/publishers/google/models/${VEO_MODEL}:predictLongRunning$`,
  );
  assert(
    create !== undefined && pathPattern.test(create.path),
    "the Veo request did not reach the model's :predictLongRunning path",
  );
  const instance = (
    create?.body.instances as Array<{
      image?: { bytesBase64Encoded?: string; mimeType?: string };
      lastFrame?: { bytesBase64Encoded?: string; mimeType?: string };
    }>
  )?.[0];
  assert(
    instance?.image?.bytesBase64Encoded === PNG.toString("base64") &&
      instance.image.mimeType === "image/png",
    "the first frame was not sent as instances[0].image",
  );
  assert(
    instance?.lastFrame?.bytesBase64Encoded === jpeg.toString("base64") &&
      instance.lastFrame.mimeType === "image/jpeg",
    "the last frame was not sent as instances[0].lastFrame",
  );
  const poll = standIn.calls.find((call) =>
    call.path.endsWith(":fetchPredictOperation"),
  );
  assert(
    poll?.body.operationName === "operations/loopback-op",
    "the operation was not polled by name",
  );
  assert(
    Buffer.isBuffer(result.video?.data) &&
      result.video.data.equals(VIDEO_BYTES),
    "the Veo clip did not reach the result",
  );
});

const LYRIA_PROMPT = "Slow ambient pads with a soft piano motif";

function predictReply(): Reply {
  return {
    status: 200,
    json: {
      predictions: [{ bytesBase64Encoded: AUDIO_BYTES.toString("base64") }],
    },
  };
}

function audioReply(mimeType: string): Reply {
  return {
    status: 200,
    json: {
      candidates: [
        {
          content: {
            parts: [
              {
                inlineData: { mimeType, data: AUDIO_BYTES.toString("base64") },
              },
            ],
          },
        },
      ],
    },
  };
}

await test("Lyria on Vertex is opt-in: a project alone does not enable it", async () => {
  reset();
  const lyria = new LyriaMusic("");
  assert(!lyria.isConfigured(), "a project alone configured the Vertex route");
  const failure = await failureOf(() =>
    lyria.generate({ prompt: LYRIA_PROMPT }),
  );
  assert(
    failure.includes("MUSIC_PROVIDER_NOT_CONFIGURED"),
    "generating without a key or the opt-in was not refused",
  );
  assert(standIn.calls.length === 0, "a request was sent without the opt-in");
});

await test("Lyria on Vertex through generate(): lyria-002 goes to :predict with the token", async () => {
  reset();
  standIn.predict = predictReply;
  const result = await withEnv({ LYRIA_VERTEX_MODEL: "lyria-002" }, () =>
    new NeuroLink().generate({
      input: { text: "" },
      provider: "vertex",
      output: {
        mode: "music",
        music: { provider: "lyria", prompt: LYRIA_PROMPT, genre: "ambient" },
      },
    }),
  );
  const call = standIn.calls[0];
  assert(
    call?.path ===
      `/v1/projects/${PROJECT}/locations/us-central1/publishers/google/models/lyria-002:predict`,
    "the request did not reach lyria-002's :predict path in us-central1",
  );
  assert(
    call?.authorization === `Bearer ${TOKEN}`,
    "the request did not carry the exchanged access token",
  );
  const instances = call?.body.instances as Array<{ prompt?: string }>;
  assert(
    instances?.[0]?.prompt === `${LYRIA_PROMPT}. Genre: ambient`,
    "the prompt and genre were not sent as instances[0].prompt",
  );
  assert(
    Buffer.isBuffer(result.music?.buffer) &&
      result.music.buffer.equals(AUDIO_BYTES) &&
      result.music.format === "wav",
    "the generated audio did not reach the result as WAV",
  );
});

await test("Lyria on Vertex: LYRIA_VERTEX_LOCATION sets the location in the path", async () => {
  reset();
  standIn.predict = predictReply;
  await withEnv({ LYRIA_VERTEX_LOCATION: "europe-west4" }, () =>
    new LyriaMusic("").generate({ prompt: LYRIA_PROMPT }),
  );
  assert(
    standIn.calls[0]?.path ===
      `/v1/projects/${PROJECT}/locations/europe-west4/publishers/google/models/lyria-002:predict`,
    "the location was not used, or the default model was not lyria-002",
  );
});

await test("Lyria on Vertex refuses a location that is not region-shaped", async () => {
  for (const location of ["evil.example.com/x#", "US-Central1", "a b"]) {
    reset();
    const failure = await withEnv({ LYRIA_VERTEX_LOCATION: location }, () =>
      failureOf(() => new LyriaMusic("").generate({ prompt: LYRIA_PROMPT })),
    );
    assert(
      failure.includes("MUSIC_PROVIDER_NOT_CONFIGURED") &&
        failure.includes("LYRIA_VERTEX_LOCATION"),
      "a malformed location was not refused by name",
    );
    assert(standIn.calls.length === 0, "a request was sent for a bad location");
  }
});

await test("Lyria on Vertex percent-encodes a per-call model id", async () => {
  reset();
  standIn.predict = predictReply;
  standIn.content = () => audioReply("audio/mpeg");
  await withEnv({ LYRIA_VERTEX_MODEL: "lyria-002" }, async () => {
    await new LyriaMusic("").generate({
      prompt: LYRIA_PROMPT,
      model: "lyria-002/../../other?x=1",
    });
    await new LyriaMusic("").generate({
      prompt: LYRIA_PROMPT,
      model: "lyria-3/../other#y",
    });
  });
  assert(
    standIn.calls[0]?.path.endsWith(
      "/publishers/google/models/lyria-002%2F..%2F..%2Fother%3Fx%3D1:predict",
    ) === true,
    "the :predict path carries the model id unencoded",
  );
  assert(
    standIn.calls[1]?.path.endsWith(
      "/publishers/google/models/lyria-3%2F..%2Fother%23y:generateContent",
    ) === true,
    "the :generateContent path carries the model id unencoded",
  );
});

await test("Lyria 3 on Vertex: generateContent on global, audio and text modalities", async () => {
  reset();
  standIn.content = () => audioReply("audio/mpeg");
  const result = await withEnv({ LYRIA_VERTEX_MODEL: "lyria-002" }, () =>
    new LyriaMusic("").generate({
      prompt: LYRIA_PROMPT,
      model: "lyria-3-pro-preview",
    }),
  );
  const call = standIn.calls[0];
  assert(
    call?.path ===
      `/v1beta1/projects/${PROJECT}/locations/global/publishers/google/models/lyria-3-pro-preview:generateContent`,
    "a Lyria 3 id did not reach generateContent on the global location",
  );
  const config = call?.body.generationConfig as
    | { responseModalities?: string[] }
    | undefined;
  assert(
    config?.responseModalities?.join() === "AUDIO,TEXT",
    "the request did not ask for both the AUDIO and TEXT modalities",
  );
  assert(
    result.buffer.equals(AUDIO_BYTES) && result.format === "mp3",
    "the generated audio did not reach the result as MP3",
  );
});

await test("Lyria with an AI Studio key sends a Vertex-only model to Vertex", async () => {
  reset();
  standIn.predict = predictReply;
  await withEnv({ LYRIA_VERTEX_LOCATION: "us-central1" }, () =>
    new LyriaMusic(LYRIA_KEY).generate({
      prompt: LYRIA_PROMPT,
      model: "lyria-002",
    }),
  );
  const call = standIn.calls[0];
  assert(
    standIn.calls.length === 1 &&
      call?.path.endsWith("/models/lyria-002:predict") === true,
    "lyria-002 was not sent to the Vertex :predict route",
  );
  assert(
    call?.authorization === `Bearer ${TOKEN}` && !call.path.includes(LYRIA_KEY),
    "the Vertex request did not use the access token alone",
  );
});

await test("Lyria with an AI Studio key refuses a Vertex-only model when Vertex is not set up", async () => {
  reset();
  const failure = await failureOf(() =>
    new LyriaMusic(LYRIA_KEY).generate({
      prompt: LYRIA_PROMPT,
      model: "lyria-002",
    }),
  );
  assert(
    failure.includes("MUSIC_PROVIDER_NOT_CONFIGURED") &&
      failure.includes("Vertex AI only"),
    "a Vertex-only model was not refused with the reason",
  );
  assert(
    standIn.calls.length === 0,
    "a Vertex-only model was sent to the AI Studio endpoint",
  );
});

await test("Lyria with an AI Studio key keeps a Lyria 3 model on AI Studio", async () => {
  reset();
  standIn.content = () => audioReply("audio/wav");
  await withEnv({ LYRIA_VERTEX_MODEL: "lyria-002" }, () =>
    new LyriaMusic(LYRIA_KEY).generate({
      prompt: LYRIA_PROMPT,
      model: "lyria-3-pro-preview",
    }),
  );
  const call = standIn.calls[0];
  assert(
    call?.path ===
      `/v1beta/models/lyria-3-pro-preview:generateContent?key=${LYRIA_KEY}`,
    "a Lyria 3 id did not stay on the AI Studio endpoint with the key",
  );
  assert(
    call?.authorization === undefined,
    "the Google Cloud token was sent to the AI Studio endpoint",
  );
});

for (const res of hanging) {
  res.destroy();
}
server.closeAllConnections();
await new Promise<void>((resolve) => server.close(() => resolve()));

await runSuite();
