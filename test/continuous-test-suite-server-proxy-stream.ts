#!/usr/bin/env tsx
/**
 * Continuous Test Suite: routes that frame their own reply, on every server
 * adapter.
 *
 * Each case serves the built adapters (`dist/server`) over real HTTP. The
 * `/v1/messages` route is pointed at an OpenAI-compatible stand-in on
 * loopback; the other reply forms come from a route registered by the suite.
 * The passthrough and account-pool cases send the Anthropic URL to a second
 * stand-in, and every other non-loopback request from this process fails. HOME
 * is a temp directory, so the pool sees only the fake accounts made here.
 *
 * Run: pnpm run test:server-proxy-stream
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { Agent, createServer, request as httpRequest } from "node:http";
import type { ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as zlib from "node:zlib";
import type { AddressInfo, Socket } from "node:net";
import type {
  MiddlewareDefinition,
  RouteGroup,
  ServerContext,
} from "../dist/index.js";
import { connect, createServer as createTcpServer } from "node:net";
import type { Hono } from "hono";
import { Readable } from "node:stream";
import { bodyLimit } from "hono/body-limit";
import { defineSuite } from "./helpers/harness.js";

// Set before the package loads: its token store and proxy state live under HOME.
const home = mkdtempSync(join(tmpdir(), "nl-proxy-stream-"));
process.env.HOME = home;
process.env.USERPROFILE = home;

const { NeuroLink, logger } = await import("../dist/index.js");
const {
  createCacheMiddleware,
  createClaudeProxyRoutes,
  ExpressServerAdapter,
  FastifyServerAdapter,
  HonoServerAdapter,
  KoaServerAdapter,
} = await import("../dist/server/index.js");
// The pool's API-key account; set after the imports so no .env can replace it.
process.env.ANTHROPIC_API_KEY = "fake-key";

// The pool's OAuth account, with a captured client header set that accepts zstd.
mkdirSync(join(home, ".neurolink", "header-snapshots"), { recursive: true });
writeFileSync(
  join(home, ".neurolink", "anthropic-credentials.json"),
  JSON.stringify({
    email: "oauth-fixture",
    oauth: { accessToken: "fake-token", expiresAt: Date.now() + 86_400_000 },
  }),
);
writeFileSync(
  join(home, ".neurolink", "header-snapshots", "anthropic_oauth-fixture.json"),
  JSON.stringify({
    capturedFrom: "genuine-claude-code",
    headers: { "accept-encoding": "gzip, br, zstd" },
  }),
);

type Json = Record<string, unknown>;

const MODEL = "fixture-model";
/** Longer than the adapter's request timeout below. */
const SLOW_MS = 700;
let upstreamDelay = 0;
let upstreamCalls = 0;
let upstreamStatus = 200;
/** While set, both stand-ins take a request and never answer it. */
let silent = false;
/** One entry per request a silent stand-in took: has its connection closed? */
const unanswered: Array<{ closed: boolean }> = [];
function leaveUnanswered(response: ServerResponse): void {
  const entry = { closed: false };
  unanswered.push(entry);
  response.once("close", () => (entry.closed = true));
}

async function until(done: () => boolean, ms: number): Promise<boolean> {
  const end = Date.now() + ms;
  while (!done() && Date.now() < end) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  return done();
}

const frame = (delta: Json, finishReason: string | null = null): Json => ({
  id: "chatcmpl-fixture",
  object: "chat.completion.chunk",
  created: 1,
  model: MODEL,
  choices: [{ index: 0, delta, finish_reason: finishReason }],
});

const upstream = createServer((request, response) => {
  request.resume();
  request.on("end", () => {
    upstreamCalls++;
    if (silent) {
      leaveUnanswered(response);
      return;
    }
    setTimeout(() => {
      if (upstreamStatus !== 200) {
        response.writeHead(upstreamStatus, {
          "content-type": "application/json",
        });
        response.end(JSON.stringify({ error: { message: "bad request" } }));
        return;
      }
      response.writeHead(200, { "content-type": "text/event-stream" });
      for (const data of [
        frame({ role: "assistant", content: "Hello from " }),
        frame({ content: "upstream." }),
        frame({}, "stop"),
      ]) {
        response.write(`data: ${JSON.stringify(data)}\n\n`);
      }
      response.end("data: [DONE]\n\n");
    }, upstreamDelay);
  });
});

const MESSAGE = {
  id: "msg_fixture",
  type: "message",
  role: "assistant",
  model: "claude-sonnet-4-5",
  content: [{ type: "text", text: "Hello from Anthropic." }],
  stop_reason: "end_turn",
  stop_sequence: null,
  usage: { input_tokens: 3, output_tokens: 4 },
};
const ANTHROPIC_EVENTS = [
  {
    type: "message_start",
    message: { ...MESSAGE, content: [], stop_reason: null },
  },
  {
    type: "content_block_start",
    index: 0,
    content_block: { type: "text", text: "" },
  },
  {
    type: "content_block_delta",
    index: 0,
    delta: { type: "text_delta", text: "Hello from Anthropic." },
  },
  { type: "content_block_stop", index: 0 },
  {
    type: "message_delta",
    delta: { stop_reason: "end_turn", stop_sequence: null },
    usage: { output_tokens: 4 },
  },
  { type: "message_stop" },
]
  .map((data) => `event: ${data.type}\ndata: ${JSON.stringify(data)}\n\n`)
  .join("");
/** What the proxy asked the Anthropic stand-in to compress with. */
let askedEncoding = "";
/**
 * Stands in for the Anthropic API, and compresses as it may: with zstd, which
 * not every supported Node decodes, whenever the request accepts it.
 */
const anthropic = createServer((request, response) => {
  let received = "";
  request.setEncoding("utf8").on("data", (chunk) => (received += chunk));
  request.on("end", () => {
    askedEncoding = String(request.headers["accept-encoding"] ?? "");
    if (silent) {
      leaveUnanswered(response);
      return;
    }
    const { stream } = JSON.parse(received || "{}") as { stream?: boolean };
    const text = stream ? ANTHROPIC_EVENTS : JSON.stringify(MESSAGE);
    const zstd = askedEncoding.includes("zstd") && "zstdCompressSync" in zlib;
    const body = zstd ? zlib.zstdCompressSync(text) : zlib.gzipSync(text);
    response.writeHead(200, {
      "content-type": stream ? "text/event-stream" : "application/json",
      "content-encoding": zstd ? "zstd" : "gzip",
      "content-length": String(body.length),
    });
    response.end(body);
  });
});

// Nothing here may leave the machine, a regression included.
const realFetch = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const url = new URL(input instanceof Request ? input.url : input);
  if (url.hostname === "api.anthropic.com") {
    const { port } = anthropic.address() as AddressInfo;
    return realFetch(`http://127.0.0.1:${port}${url.pathname}`, init);
  }
  if (url.hostname !== "127.0.0.1") {
    throw new Error("blocked: the suite only talks to loopback");
  }
  return realFetch(input, init);
};

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createTcpServer().once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address() as AddressInfo;
      probe.close(() => resolve(port));
    });
  });
}

async function listening(port: number): Promise<void> {
  const open = () =>
    new Promise<boolean>((resolve) => {
      const socket: Socket = connect(port, "127.0.0.1", () => {
        socket.destroy();
        resolve(true);
      });
      socket.once("error", () => resolve(false));
    });
  while (!(await open())) {
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

/** Set when the client leaves a text stream that never ends by itself. */
let released = false;
async function* endless(): AsyncGenerator<string> {
  try {
    for (;;) {
      yield "data: tick\n\n";
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  } finally {
    released = true;
  }
}

async function* framed(): AsyncGenerator<string> {
  yield "event: one\ndata: 1\n\n";
  yield "event: two\ndata: 2\n\n";
}

const OWN_REPLIES: Record<string, () => unknown> = {
  text: framed,
  endless,
  response: () =>
    new Response("teapot", {
      status: 418,
      headers: { "content-type": "text/plain", "x-own": "yes" },
    }),
  cookies: () =>
    new Response("ok", {
      headers: [
        ["set-cookie", "a=1"],
        ["set-cookie", "b=2"],
      ],
    }),
  refusal: () => ({
    type: "error",
    error: { type: "rate_limit_error", message: "slow down" },
  }),
  status: () => ({ httpStatus: 409, note: "conflict" }),
  null: () => null,
  // Both halves of one character in two chunks, then bytes.
  split: async function* () {
    yield "data: ";
    yield undefined as unknown as string;
    yield "\uD83D";
    yield "\uDE00\n\n";
    yield new Uint8Array(Buffer.from("data: 2\n\n"));
    yield "\uD83D";
  },
  ...Object.fromEntries(
    [204, 205, 304].map((httpStatus) => [
      `status${httpStatus}`,
      () => ({ httpStatus }),
    ]),
  ),
  broken: async function* () {
    yield "data: 1\n\n";
    throw new TypeError("upstream-only words");
  },
  ...Object.fromEntries(
    ["constructor", "toString", "__proto__"].map((type) => [
      `inherited-${type}`,
      () => ({ type: "error", error: { type, message: "odd" } }),
    ]),
  ),
};

const BYTES = [0x00, 0xff, 0xfe, 0x7b, 0x22];
const PLAIN: Record<string, () => unknown> = {
  string: () => 'héllo "there"\n',
  buffer: () => Buffer.from(BYTES),
  uint8: () => new Uint8Array(BYTES),
  object: () => ({ note: "plain" }),
};
const PLAIN_EXPECTED: Record<string, [type: string, body: Buffer]> = {
  string: ["text/plain; charset=utf-8", Buffer.from('héllo "there"\n')],
  buffer: ["application/octet-stream", Buffer.from(BYTES)],
  uint8: ["application/octet-stream", Buffer.from(BYTES)],
  object: ["application/json", Buffer.from('{"note":"plain"}')],
};
const plainRoutes = [true, false].flatMap((enabled) =>
  Object.entries(PLAIN).map(([kind, reply]) => ({
    method: "GET" as const,
    path: `/own/plain/${enabled}/${kind}`,
    description: kind,
    handler: async (ctx: ServerContext) => {
      if (ctx.query.type) {
        ctx.responseHeaders = {
          ...ctx.responseHeaders,
          "content-type": ctx.query.type,
        };
      }
      return reply();
    },
    streaming: { enabled, handlerFramed: true },
  })),
);

/** The signals of the handlers that ran, newest last. */
const signals: AbortSignal[] = [];
function aborted(signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve();
    }
    signal.addEventListener("abort", () => resolve(), { once: true });
  });
}
const see = (ctx: ServerContext): AbortSignal => {
  const signal = ctx.abortSignal as AbortSignal;
  signals.push(signal);
  return signal;
};
const pause = () => new Promise((resolve) => setTimeout(resolve, 100));

/** POST routes whose handler does nothing until its client is gone. */
const WAITING = {
  "framed-generator": {
    streaming: { enabled: true, handlerFramed: true },
    handler: async (ctx: ServerContext) => {
      const signal = see(ctx);
      return (async function* () {
        await aborted(signal);
        yield "data: gone\n\n";
      })();
    },
  },
  framed: {
    streaming: { enabled: true, handlerFramed: true },
    handler: async (ctx: ServerContext) => {
      await aborted(see(ctx));
      return {};
    },
  },
  ordinary: {
    streaming: undefined,
    handler: async (ctx: ServerContext) => {
      await aborted(see(ctx));
      return {};
    },
  },
  events: {
    streaming: { enabled: true },
    handler: async (ctx: ServerContext) => {
      await aborted(see(ctx));
      return {};
    },
  },
};
/** POST routes that answer while their client is still there. */
const ANSWERING = {
  framed: {
    streaming: { enabled: true, handlerFramed: true },
    handler: async (ctx: ServerContext) => {
      see(ctx);
      await pause();
      return { ok: true };
    },
  },
  "framed-generator": {
    streaming: { enabled: true, handlerFramed: true },
    handler: async (ctx: ServerContext) => {
      see(ctx);
      return (async function* () {
        yield "data: 1\n\n";
        await pause();
        yield "data: 2\n\n";
      })();
    },
  },
  ordinary: {
    streaming: undefined,
    handler: async (ctx: ServerContext) => {
      see(ctx);
      await pause();
      return { ok: true };
    },
  },
  events: {
    streaming: { enabled: true },
    handler: async (ctx: ServerContext) => {
      see(ctx);
      await pause();
      return { ok: true };
    },
  },
};
const postRoutes = (
  [
    ["waiting", WAITING],
    ["answering", ANSWERING],
  ] as const
).flatMap(([group, routes]) =>
  Object.entries(routes).map(([name, route]) => ({
    method: "POST" as const,
    path: `/own/${group}/${name}`,
    description: name,
    ...route,
  })),
);

/** The signals the proxy routes' handlers were given, newest last. */
const proxied: AbortSignal[] = [];
function watched(group: RouteGroup): RouteGroup {
  return {
    ...group,
    routes: group.routes.map((route) => ({
      ...route,
      handler: async (ctx: ServerContext) => {
        proxied.push(ctx.abortSignal as AbortSignal);
        return route.handler(ctx);
      },
    })),
  };
}

/** A proxy group declared as not a stream, so the request timeout applies. */
function timed(group: RouteGroup): RouteGroup {
  return {
    ...group,
    routes: group.routes.map((route) => ({
      ...route,
      streaming: { enabled: false, handlerFramed: true },
    })),
  };
}

/** What would relabel an event stream as a cacheable JSON reply. */
const JSON_HEADERS = {
  "Content-Type": "application/json",
  "Cache-Control": "max-age=60",
  "X-Accel-Buffering": "yes",
};

const ownRoutes = {
  prefix: "/own",
  routes: [
    ...Object.entries(OWN_REPLIES).map(([name, reply]) => ({
      method: "GET" as const,
      path: `/own/${name}`,
      description: name,
      handler: async () => reply(),
      streaming: { enabled: true, handlerFramed: true },
    })),
    {
      method: "GET" as const,
      path: "/own/slow/:id",
      description: "slow, with a parameter",
      handler: async () => {
        await new Promise((resolve) => setTimeout(resolve, SLOW_MS));
        return { done: true };
      },
      streaming: { enabled: true, handlerFramed: true },
    },
    {
      method: "GET" as const,
      path: "/own/long",
      description: "not a stream route, but its reply outlasts the timeout",
      handler: async (ctx: ServerContext) => {
        const signal = see(ctx);
        return (async function* () {
          for (let i = 0; i < 5; i++) {
            await new Promise((resolve) => setTimeout(resolve, SLOW_MS / 4));
            yield signal.aborted ? "data: aborted\n\n" : `data: ${i}\n\n`;
          }
        })();
      },
      streaming: { enabled: false, handlerFramed: true },
    },
    {
      method: "GET" as const,
      path: "/own/empty",
      description: "no body, though the route says how long it is",
      handler: async (ctx: ServerContext) => {
        const status = Number(ctx.query.status);
        if (ctx.query.form === "response") {
          return new Response(null, {
            status,
            headers: { "content-length": "5", "content-type": "text/plain" },
          });
        }
        ctx.responseHeaders = {
          ...ctx.responseHeaders,
          "content-length": "5",
          "content-type": "text/plain",
        };
        return { httpStatus: status };
      },
      streaming: { enabled: true, handlerFramed: true },
    },
    ...plainRoutes,
    {
      method: "POST" as const,
      path: "/own/chunks",
      description: "chunks, from a handler that says they are JSON",
      handler: async (ctx: ServerContext) => {
        ctx.responseHeaders = { ...ctx.responseHeaders, ...JSON_HEADERS };
        return framed();
      },
      streaming: { enabled: true, handlerFramed: true },
    },
    ...postRoutes,
    {
      method: "GET" as const,
      path: "/own/stuck/:id",
      description: "not a stream, and ignores the signal",
      handler: () => new Promise<never>(() => {}),
      streaming: { enabled: false, handlerFramed: true },
    },
    {
      method: "GET" as const,
      path: "/own/unframed",
      description: "an ordinary route to compare headers with",
      handler: async () => ({ ok: true }),
    },
  ],
};

/** Headers that describe one body, so two replies need not share them. */
const BODY_HEADERS = new Set([
  "cache-control",
  "connection",
  "content-length",
  "content-type",
  "date",
  "etag",
  "keep-alive",
  "transfer-encoding",
]);

const ADAPTERS = {
  Hono: HonoServerAdapter,
  Express: ExpressServerAdapter,
  Fastify: FastifyServerAdapter,
  Koa: KoaServerAdapter,
};

const { test, runSuite } = defineSuite("Server adapters: proxy replies", {
  offline: true,
});

await runSuite(async () => {
  await new Promise<void>((resolve) =>
    upstream.listen(0, "127.0.0.1", () => resolve()),
  );
  await new Promise<void>((resolve) =>
    anthropic.listen(0, "127.0.0.1", () => resolve()),
  );
  const neurolink = new NeuroLink({
    credentials: {
      deepinfra: {
        apiKey: "fake-key",
        baseURL: `http://127.0.0.1:${(upstream.address() as AddressInfo).port}/v1`,
      },
    },
  });

  for (const [name, Adapter] of Object.entries(ADAPTERS)) {
    const port = await freePort();
    const server = new Adapter(neurolink, {
      port,
      host: "127.0.0.1",
      timeout: SLOW_MS / 2,
      cors: { origins: ["http://app.test"] },
      rateLimit: { maxRequests: 10_000 },
    });
    const router = {
      resolve: (model: string) => ({ provider: "deepinfra", model }),
      getFallbackChain: () => [],
      isClaudeTarget: () => false,
    };
    server.registerRouteGroup(watched(createClaudeProxyRoutes(router, "")));
    server.registerRouteGroup(
      watched(createClaudeProxyRoutes(undefined, "/pt", "fill-first", true)),
    );
    server.registerRouteGroup(timed(createClaudeProxyRoutes(router, "/t")));
    server.registerRouteGroup(
      timed(createClaudeProxyRoutes(undefined, "/t/pt", "fill-first", true)),
    );
    server.registerRouteGroup(
      timed(
        createClaudeProxyRoutes(
          undefined,
          "/t/key",
          "fill-first",
          false,
          undefined,
          new Set(["anthropic:env"]),
        ),
      ),
    );
    for (const [prefix, account] of [
      ["/key", "anthropic:env"],
      ["/oauth", "anthropic:legacy-default"],
    ]) {
      server.registerRouteGroup(
        watched(
          createClaudeProxyRoutes(
            undefined,
            prefix,
            "fill-first",
            false,
            undefined,
            new Set([account]),
          ),
        ),
      );
    }
    server.registerRouteGroup(ownRoutes);
    await server.initialize();
    await server.start();
    await listening(port);
    const url = `http://127.0.0.1:${port}`;

    const messages = (stream: boolean, prefix = "") =>
      fetch(`${url}${prefix}/v1/messages`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: "http://app.test",
          "accept-encoding": "gzip, br, zstd",
        },
        body: JSON.stringify({
          // The Anthropic-backed routes serve Claude models only.
          model: prefix ? "claude-sonnet-4-5" : MODEL,
          max_tokens: 64,
          stream,
          messages: [{ role: "user", content: "Say hello." }],
        }),
      });

    await test(`${name}: a streamed /v1/messages reply arrives`, async () => {
      const response = await messages(true);
      assert.equal(response.status, 200, "status");
      assert.match(
        response.headers.get("content-type") ?? "",
        /text\/event-stream/,
        "content type",
      );
      assert.equal(
        response.headers.get("x-accel-buffering"),
        "no",
        "buffering",
      );
      const text = await response.text();
      assert.ok(text.includes("event: message_start"), "no message_start");
      assert.ok(text.includes("Hello from "), "no content");
      assert.ok(text.includes("event: message_stop"), "no message_stop");
    });

    await test(`${name}: a non-streamed /v1/messages reply is JSON`, async () => {
      const response = await messages(false);
      assert.equal(response.status, 200, "status");
      assert.match(
        response.headers.get("content-type") ?? "",
        /application\/json/,
        "content type",
      );
      const body = (await response.json()) as {
        type: string;
        content: Array<{ text?: string }>;
      };
      assert.equal(body.type, "message", "type");
      assert.equal(body.content[0]?.text, "Hello from upstream.", "text");
    });

    await test(`${name}: a slow /v1/messages reply is not cut off`, async () => {
      upstreamDelay = SLOW_MS;
      try {
        for (const stream of [false, true]) {
          const response = await messages(stream);
          assert.equal(response.status, 200, `status, stream ${stream}`);
          assert.ok(
            (await response.text()).includes("Hello from "),
            `content, stream ${stream}`,
          );
        }
      } finally {
        upstreamDelay = 0;
      }
    });

    await test(`${name}: what middleware sets survives a framed reply`, async () => {
      const get = async (path: string) => {
        const response = await fetch(`${url}/own/${path}`, {
          headers: { origin: "http://app.test" },
        });
        await response.text();
        return response.headers;
      };
      const expected = [...(await get("unframed")).keys()].filter(
        (key) => !BODY_HEADERS.has(key),
      );
      assert.ok(expected.length > 0, "nothing to compare");
      const replies: Array<[string, Headers]> = [];
      for (const path of ["status", "text", "response", "refusal"]) {
        replies.push([path, await get(path)]);
      }
      for (const stream of [false, true]) {
        const response = await messages(stream);
        await response.text();
        replies.push([`messages, stream ${stream}`, response.headers]);
      }
      for (const [label, headers] of replies) {
        assert.equal(
          headers.get("access-control-allow-origin"),
          "http://app.test",
          `allowed origin on ${label}`,
        );
        assert.deepEqual(
          expected.filter((key) => !headers.has(key)),
          [],
          `headers missing on ${label}`,
        );
      }
    });

    await test(`${name}: a slow framed route with a parameter is not cut off`, async () => {
      const response = await fetch(`${url}/own/slow/7`);
      assert.equal(response.status, 200, "status");
      assert.deepEqual(await response.json(), { done: true }, "body");
    });

    await test(`${name}: an upstream refusal is reported as neurolink proxy reports it`, async () => {
      upstreamStatus = 400;
      try {
        const whole = await messages(false);
        assert.notEqual(whole.status, 200, "status, stream false");
        assert.equal(((await whole.json()) as Json).type, "error", "body");
        // Another provider's model: the stream has started by the time the
        // upstream answers, so the refusal can only be an event in it.
        const streamed = await messages(true);
        assert.equal(streamed.status, 200, "status, stream true");
        assert.ok(
          (await streamed.text()).includes("event: error"),
          "no error event",
        );
      } finally {
        upstreamStatus = 200;
      }
    });

    await test(`${name}: a compressed passthrough stream can be read`, async () => {
      const response = await messages(true, "/pt");
      assert.equal(response.status, 200, "status");
      assert.ok(
        !askedEncoding.includes("zstd"),
        "the upstream was asked for an encoding the runtime may not decode",
      );
      assert.equal(response.headers.get("content-encoding"), null, "encoding");
      assert.equal(await response.text(), ANTHROPIC_EVENTS, "events");
    });

    // `fetch` always sends accept-encoding, so a client with none needs http.
    const bare = (stream: boolean) =>
      new Promise<string>((resolve, reject) => {
        const request = httpRequest(
          `${url}/oauth/v1/messages`,
          { method: "POST", headers: { "content-type": "application/json" } },
          (response) => {
            let text = "";
            response.setEncoding("utf8").on("data", (chunk) => (text += chunk));
            response.on("end", () => resolve(text));
          },
        );
        request.on("error", reject);
        request.end(
          JSON.stringify({
            model: "claude-sonnet-4-5",
            max_tokens: 64,
            stream,
            messages: [{ role: "user", content: "Say hello." }],
          }),
        );
      });

    for (const stream of [true, false]) {
      const kind = stream ? "streamed" : "non-streamed";
      const check = (text: string) => {
        assert.ok(
          askedEncoding && !askedEncoding.includes("zstd"),
          "the upstream was asked for an encoding the runtime may not decode",
        );
        if (stream) {
          assert.ok(text.includes("Hello from Anthropic."), "no content");
          assert.ok(text.includes("event: message_stop"), "no message_stop");
        } else {
          assert.equal((JSON.parse(text) as Json).type, "message", "type");
        }
      };

      await test(`${name}: a ${kind} pool reply can be read`, async () => {
        askedEncoding = "";
        const response = await messages(stream, "/key");
        assert.equal(response.status, 200, "status");
        check(await response.text());
      });

      await test(`${name}: a ${kind} pool reply with captured headers can be read`, async () => {
        askedEncoding = "";
        check(await bare(stream));
      });
    }

    await test(`${name}: every Set-Cookie header is sent`, async () => {
      const response = await fetch(`${url}/own/cookies`);
      await response.text();
      assert.deepEqual(response.headers.getSetCookie(), ["a=1", "b=2"]);
    });

    await test(`${name}: each reply form is sent as it is`, async () => {
      const get = async (path: string) => {
        const response = await fetch(`${url}/own/${path}`);
        return {
          status: response.status,
          type: response.headers.get("content-type") ?? "",
          own: response.headers.get("x-own"),
          text: await response.text(),
        };
      };
      const text = await get("text");
      assert.equal(
        text.text,
        "event: one\ndata: 1\n\nevent: two\ndata: 2\n\n",
        "framed text",
      );
      assert.match(text.type, /text\/event-stream/, "framed text type");
      const own = await get("response");
      assert.deepEqual(
        [own.status, own.own, own.text],
        [418, "yes", "teapot"],
        "Response",
      );
      const refusal = await get("refusal");
      assert.equal(refusal.status, 429, "error status");
      assert.equal((JSON.parse(refusal.text) as Json).type, "error", "error");
      const status = await get("status");
      assert.deepEqual(
        [status.status, JSON.parse(status.text)],
        [409, { note: "conflict" }],
        "httpStatus",
      );
    });

    const post = (path: string, stream: boolean, signal?: AbortSignal) =>
      fetch(`${url}${path}`, {
        method: "POST",
        signal,
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model:
            path.endsWith("/v1/messages") && !/pt|key|oauth/.test(path)
              ? MODEL
              : "claude-sonnet-4-5",
          max_tokens: 64,
          stream,
          messages: [{ role: "user", content: "Say hello." }],
        }),
      });

    await test(`${name}: a framed route that is not a stream times out`, async () => {
      const response = await fetch(`${url}/own/stuck/7`, {
        signal: AbortSignal.timeout(5000),
      });
      assert.equal(response.status, 504, "status");
      await response.text();
    });

    await test(`${name}: a reply that has started outlasts the timeout`, async () => {
      signals.length = 0;
      const response = await fetch(`${url}/own/long`);
      assert.equal(
        await response.text(),
        "data: 0\n\ndata: 1\n\ndata: 2\n\ndata: 3\n\ndata: 4\n\n",
      );
      assert.equal(signals[0]?.aborted, false, "aborted");
    });

    await test(`${name}: the timeout cancels the upstream request`, async () => {
      for (const path of [
        "/t/v1/messages",
        "/t/pt/v1/messages",
        "/t/key/v1/messages",
      ]) {
        silent = true;
        unanswered.length = 0;
        try {
          const response = await post(path, false, AbortSignal.timeout(5000));
          assert.equal(response.status, 504, `status, ${path}`);
          await response.text();
          assert.ok(unanswered.length > 0, `upstream not called, ${path}`);
          assert.ok(
            await until(() => unanswered.every((e) => e.closed), 1000),
            `the upstream request was left open, ${path}`,
          );
        } finally {
          silent = false;
          upstream.closeAllConnections();
          anthropic.closeAllConnections();
        }
      }
    });

    await test(`${name}: a completed proxy reply is not a client leaving`, async () => {
      proxied.length = 0;
      const lines: string[] = [];
      const { debug, log, warn, error } = console;
      const keep = (...args: unknown[]) => {
        lines.push(JSON.stringify(args));
      };
      Object.assign(console, {
        debug: keep,
        log: keep,
        warn: keep,
        error: keep,
      });
      process.env.NEUROLINK_DEBUG = "true";
      logger.setLogLevel("debug");
      try {
        for (const prefix of ["", "/pt", "/key", "/oauth"]) {
          for (const stream of [true, false]) {
            // `agent: false` closes the connection once the reply is done.
            await new Promise<void>((resolve, reject) => {
              const request = httpRequest(
                `${url}${prefix}/v1/messages`,
                {
                  agent: false,
                  method: "POST",
                  headers: { "content-type": "application/json" },
                },
                (response) => {
                  response.resume().on("end", () => resolve());
                },
              );
              request.on("error", reject);
              request.end(
                JSON.stringify({
                  model: prefix ? "claude-sonnet-4-5" : MODEL,
                  max_tokens: 64,
                  stream,
                  messages: [{ role: "user", content: "Say hello." }],
                }),
              );
            });
          }
        }
        await pause();
      } finally {
        Object.assign(console, { debug, log, warn, error });
        delete process.env.NEUROLINK_DEBUG;
        logger.setLogLevel("info");
      }
      assert.equal(proxied.length, 8, "handlers run");
      assert.deepEqual(
        proxied.map((signal) => signal.aborted),
        proxied.map(() => false),
      );
      assert.ok(lines.length > 0, "nothing was captured");
      assert.deepEqual(
        lines.filter((line) =>
          /cancel|disconnect|client[ _-]?(closed|left|abort)/i.test(line),
        ),
        [],
        "a cancel was logged",
      );
    });

    await test(`${name}: a null result is sent as JSON null`, async () => {
      const response = await fetch(`${url}/own/null`);
      assert.equal(response.status, 200, "status");
      assert.equal(await response.text(), "null", "body");
    });

    await test(`${name}: a status that has no body is answered without one`, async () => {
      for (const status of [204, 205, 304]) {
        const response = await fetch(`${url}/own/status${status}`);
        assert.equal(response.status, status, "status");
        assert.equal(await response.text(), "", `body, ${status}`);
      }
    });

    await test(`${name}: no handler starts after a 504`, async () => {
      const slowPort = await freePort();
      const slow = new Adapter(neurolink, {
        port: slowPort,
        host: "127.0.0.1",
        timeout: SLOW_MS / 4,
      });
      let passed = 0;
      slow.registerMiddleware({
        name: "slow",
        handler: async (_ctx, next) => {
          await new Promise((resolve) => setTimeout(resolve, SLOW_MS / 2));
          passed++;
          return next();
        },
      });
      let ran = 0;
      let announced = 0;
      slow.on("request", () => announced++);
      let answered = 0;
      slow.on("response", () => answered++);
      slow.registerRouteGroup({
        prefix: "/late",
        routes: [true, false].map((handlerFramed) => ({
          method: "GET" as const,
          path: `/late/${handlerFramed}`,
          description: "behind slow middleware",
          handler: async () => {
            ran++;
            return {};
          },
          streaming: { enabled: false, handlerFramed },
        })),
      });
      await slow.initialize();
      await slow.start();
      await listening(slowPort);
      try {
        let requests = 0;
        for (const framed of [true, false]) {
          const before = ran;
          const response = await fetch(
            `http://127.0.0.1:${slowPort}/late/${framed}`,
          );
          await response.text();
          requests++;
          assert.ok(await until(() => passed === requests, 5000), "middleware");
          await pause();
          // Only Hono counts the middleware's time, and so answers 504.
          assert.equal(response.status, name === "Hono" ? 504 : 200, "status");
          assert.equal(
            ran - before,
            response.status === 504 ? 0 : 1,
            `handler runs, framed ${framed}`,
          );
          assert.equal(announced, requests, "request events");
          assert.equal(answered, requests, "response events");
        }
      } finally {
        await slow.stop();
      }
    });

    await test(`${name}: a status that has no body drops the route's content-length`, async () => {
      for (const status of [204, 205, 304]) {
        for (const form of ["object", "response"]) {
          const response = await fetch(
            `${url}/own/empty?status=${status}&form=${form}`,
            { signal: AbortSignal.timeout(3000) },
          );
          assert.equal(response.status, status, `status, ${form}`);
          assert.equal(await response.text(), "", `body, ${status} ${form}`);
          if (status !== 304) {
            assert.equal(response.headers.get("content-type"), null, "type");
          }
        }
      }
    });

    if (name === "Hono") {
      await test(`${name}: no handler starts after a 504 that found a slow body`, async () => {
        const slowPort = await freePort();
        const slow = new HonoServerAdapter(neurolink, {
          port: slowPort,
          host: "127.0.0.1",
          timeout: SLOW_MS / 4,
        });
        await slow.initialize();
        // Reads a chunked body to its end and then replaces `c.req.raw`.
        const app = slow.getFrameworkInstance() as Hono;
        app.use("*", bodyLimit({ maxSize: 1024 * 1024 }));
        let ran = 0;
        let announced = 0;
        slow.on("request", () => announced++);
        const answered: number[] = [];
        slow.on("response", (event) => answered.push(event.statusCode));
        slow.registerRoute({
          method: "POST",
          path: "/late",
          description: "behind a body limit",
          handler: async () => {
            ran++;
            return {};
          },
          streaming: { enabled: false, handlerFramed: true },
        });
        await slow.start();
        await listening(slowPort);
        try {
          const status = await new Promise<number>((resolve, reject) => {
            const request = httpRequest(
              `http://127.0.0.1:${slowPort}/late`,
              {
                method: "POST",
                headers: { "content-type": "application/json" },
              },
              (response) => {
                response.resume();
                resolve(response.statusCode ?? 0);
              },
            );
            request.on("error", reject);
            request.write("{");
            setTimeout(() => request.end("}"), SLOW_MS / 2);
          });
          assert.equal(status, 504, "status");
          assert.ok(await until(() => announced === 1, 5000), "request event");
          await pause();
          assert.equal(ran, 0, "handler runs");
          assert.deepEqual(answered, [504], "response events");
        } finally {
          await slow.stop();
        }
      });
    }

    await test(`${name}: a character split across chunks arrives whole`, async () => {
      const response = await fetch(`${url}/own/split`, {
        signal: AbortSignal.timeout(3000),
      });
      // The last half never gets its other one.
      assert.deepEqual(
        Buffer.from(await response.arrayBuffer()),
        Buffer.from("data: \u{1F600}\n\ndata: 2\n\n\uFFFD"),
      );
    });

    await test(`${name}: what a handler answers after the 504 is cancelled`, async () => {
      const slowPort = await freePort();
      const slow = new Adapter(neurolink, {
        port: slowPort,
        host: "127.0.0.1",
        timeout: SLOW_MS / 2,
      });
      const released: string[] = [];
      // None heeds `ctx.abortSignal`.
      const answers: Record<string, () => unknown> = {
        stream: () =>
          new Readable({
            read: () => undefined,
            destroy: (error, done) => {
              released.push("stream");
              done(error);
            },
          }),
        response: () =>
          new Response(
            new ReadableStream({
              cancel: () => void released.push("response"),
            }),
          ),
        iterable: () => ({
          [Symbol.asyncIterator]: () => ({
            next: async () => ({ done: false, value: "data: 1\n\n" }),
            return: async () => {
              released.push("iterable");
              return { done: true, value: undefined };
            },
          }),
        }),
      };
      const kinds = [true, false].flatMap((framed) =>
        Object.keys(answers).map((kind) => ({ framed, kind })),
      );
      slow.registerRouteGroup({
        prefix: "/late",
        routes: kinds.map(({ framed, kind }) => ({
          method: "GET" as const,
          path: `/late/${framed}/${kind}`,
          description: "answers too late",
          handler: async () => {
            await new Promise((resolve) => setTimeout(resolve, SLOW_MS));
            return answers[kind]();
          },
          streaming: { enabled: false, handlerFramed: framed },
        })),
      });
      await slow.initialize();
      await slow.start();
      await listening(slowPort);
      try {
        for (const { framed, kind } of kinds) {
          released.length = 0;
          const response = await fetch(
            `http://127.0.0.1:${slowPort}/late/${framed}/${kind}`,
            { signal: AbortSignal.timeout(5000) },
          );
          await response.text();
          assert.equal(response.status, 504, `status, ${framed} ${kind}`);
          assert.ok(
            await until(() => released.length === 1, 3000),
            `released, framed ${framed} ${kind}`,
          );
        }
      } finally {
        await slow.stop();
      }
    });

    if (name === "Hono") {
      await test(`${name}: a timeout that answers while the handler runs aborts it`, async () => {
        const slowPort = await freePort();
        const slow = new HonoServerAdapter(neurolink, {
          port: slowPort,
          host: "127.0.0.1",
          timeout: SLOW_MS,
        });
        await slow.initialize();
        // Spends part of the budget, so the outer timeout ends first.
        slow.registerMiddleware({
          name: "slow",
          handler: async (_ctx, next) => {
            await new Promise((resolve) => setTimeout(resolve, SLOW_MS / 2));
            return next();
          },
        });
        let abortedBy504: boolean | undefined;
        let released = false;
        let requests = 0;
        slow.on("request", () => requests++);
        const answered: number[] = [];
        slow.on("response", (event) => answered.push(event.statusCode));
        let answer: () => void = () => undefined;
        const answering = new Promise<void>((resolve) => {
          answer = resolve;
        });
        slow.registerRoute({
          method: "GET",
          path: "/late",
          description: "running when the timeout ends",
          handler: async (ctx) => {
            await answering;
            abortedBy504 = ctx.abortSignal?.aborted;
            return {
              [Symbol.asyncIterator]: () => ({
                next: async () => ({ done: true, value: undefined }),
                return: async () => {
                  released = true;
                  return { done: true, value: undefined };
                },
              }),
            };
          },
          streaming: { enabled: false, handlerFramed: true },
        });
        await slow.start();
        await listening(slowPort);
        try {
          const response = await fetch(`http://127.0.0.1:${slowPort}/late`, {
            signal: AbortSignal.timeout(5000),
          });
          await response.text();
          assert.equal(response.status, 504, "status");
          // Recorded with the 504, whether or not the handler ever settles.
          assert.deepEqual(answered, [504], "response events");
          // The handler's own deadline is still ahead of it.
          answer();
          assert.ok(await until(() => released, 3000), "released");
          assert.equal(abortedBy504, true, "signal");
          await pause();
          assert.deepEqual([requests, answered], [1, [504]], "events");
        } finally {
          await slow.stop();
        }
      });

      await test(`${name}: an error thrown after the 504, or by a listener, changes nothing`, async () => {
        const slowPort = await freePort();
        const slow = new HonoServerAdapter(neurolink, {
          port: slowPort,
          host: "127.0.0.1",
          timeout: SLOW_MS / 4,
        });
        const answered: number[] = [];
        slow.on("response", (event) => answered.push(event.statusCode));
        slow.on("response", () => {
          throw new Error("listener");
        });
        let threw = false;
        slow.registerRoute({
          method: "GET",
          path: "/late",
          description: "fails too late",
          handler: async () => {
            await new Promise((resolve) => setTimeout(resolve, SLOW_MS / 2));
            threw = true;
            throw new Error("too late");
          },
          streaming: { enabled: false, handlerFramed: true },
        });
        await slow.initialize();
        await slow.start();
        await listening(slowPort);
        try {
          const response = await fetch(`http://127.0.0.1:${slowPort}/late`, {
            signal: AbortSignal.timeout(5000),
          });
          await response.text();
          assert.equal(response.status, 504, "status");
          assert.ok(await until(() => threw, 3000), "handler threw");
          await pause();
          assert.deepEqual(answered, [504], "response events");
        } finally {
          await slow.stop();
        }
      });

      for (const kind of ["global", "native GET"]) {
        await test(`${name}: hanging ${kind} middleware before a framed stream gets a 504`, async () => {
          const slowPort = await freePort();
          const slow = new HonoServerAdapter(neurolink, {
            port: slowPort,
            host: "127.0.0.1",
            timeout: SLOW_MS / 4,
          });
          await slow.initialize();
          let release: () => void = () => undefined;
          const hanging = new Promise<void>((resolve) => {
            release = resolve;
          });
          if (kind === "global") {
            slow.registerMiddleware({
              name: "hangs",
              handler: async (_ctx, next) => {
                await hanging;
                return next();
              },
            });
          } else {
            (slow.getFrameworkInstance() as Hono).get(
              "/hung",
              async (_c, next) => {
                await hanging;
                return next();
              },
            );
          }
          slow.registerRoute({
            method: "GET",
            path: "/hung",
            description: "behind middleware that hangs",
            handler: async () => framed(),
            streaming: { enabled: true, handlerFramed: true },
          });
          await slow.start();
          await listening(slowPort);
          try {
            const response = await fetch(`http://127.0.0.1:${slowPort}/hung`, {
              signal: AbortSignal.timeout(5000),
            });
            await response.text();
            assert.equal(response.status, 504, "status");
          } finally {
            release();
            await slow.stop();
          }
        });
      }

      await test(`${name}: native middleware before a framed stream leaves it untimed`, async () => {
        const slowPort = await freePort();
        const slow = new HonoServerAdapter(neurolink, {
          port: slowPort,
          host: "127.0.0.1",
          timeout: SLOW_MS / 4,
        });
        await slow.initialize();
        const app = slow.getFrameworkInstance() as Hono;
        app.get("/slow", async (_c, next) => next());
        slow.registerRoute({
          method: "GET",
          path: "/slow",
          description: "answers once its upstream has",
          handler: async () => {
            await new Promise((resolve) => setTimeout(resolve, SLOW_MS / 2));
            return framed();
          },
          streaming: { enabled: true, handlerFramed: true },
        });
        await slow.start();
        await listening(slowPort);
        try {
          const response = await fetch(`http://127.0.0.1:${slowPort}/slow`, {
            signal: AbortSignal.timeout(5000),
          });
          assert.equal(response.status, 200, "status");
          assert.match(await response.text(), /event: two/);
        } finally {
          await slow.stop();
        }
      });
    }

    await test(`${name}: an unknown error type is answered 502`, async () => {
      for (const type of ["constructor", "toString", "__proto__"]) {
        const response = await fetch(`${url}/own/inherited-${type}`);
        assert.equal(response.status, 502, type);
        assert.equal(((await response.json()) as Json).type, "error", type);
      }
    });

    await test(`${name}: plain bodies are sent unchanged`, async () => {
      for (const enabled of [true, false]) {
        for (const [kind, [type, body]] of Object.entries(PLAIN_EXPECTED)) {
          for (const own of [undefined, "application/x-own"]) {
            const query = own ? `?type=${own}` : "";
            const response = await fetch(
              `${url}/own/plain/${enabled}/${kind}${query}`,
            );
            const label = `${kind}, type ${own}, stream ${enabled}`;
            assert.equal(response.status, 200, `status, ${label}`);
            assert.equal(
              response.headers.get("content-type"),
              own ?? type,
              `content type, ${label}`,
            );
            assert.deepEqual(
              Buffer.from(await response.arrayBuffer()),
              body,
              `body, ${label}`,
            );
          }
        }
      }
    });

    await test(`${name}: framed chunks stay an event stream`, async () => {
      const layers: MiddlewareDefinition[][] = [
        [
          {
            name: "json",
            handler: async (ctx, next) => {
              ctx.responseHeaders = { ...ctx.responseHeaders, ...JSON_HEADERS };
              return next();
            },
          },
        ],
      ];
      if (name === "Fastify") {
        layers.push([
          createCacheMiddleware({ ttlMs: 60_000, methods: ["POST"] }),
        ]);
      }
      for (const middleware of layers) {
        const ownPort = await freePort();
        const own = new Adapter(neurolink, {
          port: ownPort,
          host: "127.0.0.1",
        });
        for (const each of middleware) {
          own.registerMiddleware(each);
        }
        own.registerRouteGroup(ownRoutes);
        await own.initialize();
        await own.start();
        await listening(ownPort);
        try {
          const response = await fetch(
            `http://127.0.0.1:${ownPort}/own/chunks`,
            { method: "POST" },
          );
          const label = middleware[0]?.name;
          assert.deepEqual(
            [
              response.headers.get("content-type"),
              response.headers.get("cache-control"),
              response.headers.get("x-accel-buffering"),
            ],
            ["text/event-stream", "no-cache", "no"],
            label,
          );
          assert.equal(
            await response.text(),
            "event: one\ndata: 1\n\nevent: two\ndata: 2\n\n",
            label,
          );
        } finally {
          await own.stop();
        }
      }
    });

    await test(`${name}: a failed handler stream is logged by class only`, async () => {
      const lines: string[] = [];
      const debug = console.debug;
      console.debug = (...args: unknown[]) => {
        lines.push(JSON.stringify(args));
      };
      process.env.NEUROLINK_DEBUG = "true";
      logger.setLogLevel("debug");
      try {
        const response = await fetch(`${url}/own/broken`);
        assert.ok((await response.text()).includes("Stream interrupted"));
      } finally {
        console.debug = debug;
        delete process.env.NEUROLINK_DEBUG;
        logger.setLogLevel("info");
      }
      const logged = lines.filter((line) =>
        line.includes("Stream interrupted"),
      );
      assert.equal(logged.length, 1, "debug lines");
      assert.ok(logged[0]?.includes("TypeError"), "no error class");
      assert.ok(!lines.join().includes("upstream-only words"), "error text");
    });

    for (const [route, path] of [
      ["translated", "/v1/messages"],
      ["passthrough", "/pt/v1/messages"],
      ["pool", "/key/v1/messages"],
      ["OAuth pool", "/oauth/v1/messages"],
    ]) {
      for (const stream of [true, false]) {
        const kind = stream ? "streamed" : "non-streamed";
        await test(`${name}: leaving a silent ${kind} ${route} request closes it upstream`, async () => {
          silent = true;
          unanswered.length = 0;
          const leave = new AbortController();
          try {
            const reply = post(path, stream, leave.signal)
              .then((response) => response.text())
              .catch(() => undefined);
            assert.ok(
              await until(() => unanswered.length > 0, 5000),
              "the upstream was not called",
            );
            leave.abort();
            await reply;
            assert.ok(
              await until(() => unanswered.every((e) => e.closed), 1000),
              "the upstream request was left open",
            );
          } finally {
            silent = false;
            leave.abort();
            upstream.closeAllConnections();
            anthropic.closeAllConnections();
          }
        });
      }
    }

    for (const route of Object.keys(WAITING)) {
      await test(`${name}: a waiting ${route} POST route learns its client left`, async () => {
        signals.length = 0;
        const leave = new AbortController();
        const reply = post(`/own/waiting/${route}`, false, leave.signal)
          .then((response) => response.text())
          .catch(() => undefined);
        assert.ok(
          await until(() => signals.length === 1, 5000),
          "the handler did not run",
        );
        assert.equal(signals[0]?.aborted, false, "aborted too early");
        leave.abort();
        await reply;
        assert.ok(
          await until(() => signals[0]?.aborted === true, 1000),
          "the signal was not aborted",
        );
        // Not the request timeout, which an ordinary route also has.
        assert.equal(
          (signals[0]?.reason as Error).message,
          "Client disconnected",
        );
      });
    }

    await test(`${name}: a handler learns of a client that left during middleware`, async () => {
      const slowPort = await freePort();
      const slow = new Adapter(neurolink, {
        port: slowPort,
        host: "127.0.0.1",
      });
      let entered = false;
      let left = false;
      slow.registerMiddleware({
        name: "slow",
        handler: async (_ctx, next) => {
          entered = true;
          await until(() => left, 5000);
          await pause();
          return next();
        },
      });
      slow.registerRouteGroup(ownRoutes);
      await slow.initialize();
      await slow.start();
      await listening(slowPort);
      try {
        signals.length = 0;
        const leave = new AbortController();
        const reply = fetch(`http://127.0.0.1:${slowPort}/own/waiting/framed`, {
          method: "POST",
          signal: leave.signal,
        }).catch(() => undefined);
        assert.ok(await until(() => entered, 5000), "middleware did not run");
        leave.abort();
        await reply;
        await pause();
        left = true;
        assert.ok(
          await until(() => signals[0]?.aborted === true, 1000),
          "the signal was not aborted",
        );
        assert.equal(
          (signals[0]?.reason as Error).message,
          "Client disconnected",
        );
      } finally {
        left = true;
        await slow.stop();
      }
    });

    await test(`${name}: a client that stays is not aborted`, async () => {
      signals.length = 0;
      const agent = new Agent({ keepAlive: true, maxSockets: 1 });
      const sockets = new Set<Socket>();
      try {
        for (const route of Object.keys(ANSWERING)) {
          for (let i = 0; i < 2; i++) {
            await new Promise<void>((resolve, reject) => {
              const request = httpRequest(
                `${url}/own/answering/${route}`,
                {
                  agent,
                  method: "POST",
                  headers: { "content-type": "application/json" },
                },
                (response) => {
                  assert.equal(response.statusCode, 200, route);
                  response.resume().on("end", () => resolve());
                },
              );
              request.on("socket", (socket) => sockets.add(socket));
              request.on("error", reject);
              request.end("{}");
            });
          }
        }
      } finally {
        agent.destroy();
      }
      await pause();
      assert.equal(signals.length, 8, "handlers run");
      assert.ok(sockets.size < 8, "no connection was reused");
      assert.deepEqual(
        signals.map((signal) => signal.aborted),
        signals.map(() => false),
      );
    });

    await test(`${name}: a client that leaves stops the stream`, async () => {
      released = false;
      const leave = new AbortController();
      const response = await fetch(`${url}/own/endless`, {
        signal: leave.signal,
      });
      const first = await response.body?.getReader().read();
      assert.ok(first?.value?.length, "nothing arrived while it was open");
      leave.abort();
      for (let i = 0; i < 200 && !released; i++) {
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      assert.ok(released, "the handler's stream was left running");
    });

    await server.stop();
  }

  assert.ok(upstreamCalls > 0, "the upstream was never called");
  upstream.closeAllConnections();
  upstream.close();
  anthropic.closeAllConnections();
  anthropic.close();
  rmSync(home, { recursive: true, force: true });
});
