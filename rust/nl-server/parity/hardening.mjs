/* global setImmediate */
// What a caller, or the upstream, must not be able to do to the server.
//
//   NL_SERVER_BIN=<binary> npx tsx rust/nl-server/parity/hardening.mjs
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { chunk, MODEL, ok, usageChunk, weather } from "./cases.mjs";
import {
  cleanEnv,
  fakeUpstream,
  here,
  INBOUND,
  KEY,
  limited,
  rulesDir,
  rustBinary,
  startRust,
} from "./lib.mjs";

const hi = [{ role: "user", content: "hi" }];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const sse = (value) => `data: ${JSON.stringify(value)}\n\n`;

/** Waits for `check` to hold, up to `limit` milliseconds. */
async function until(check, limit, what) {
  const end = Date.now() + limit;
  while (!(await check())) {
    assert.ok(Date.now() < end, `${what} did not happen within ${limit} ms`);
    await sleep(25);
  }
}

/** A request with full control of its headers, `Host` included. */
function send(server, { body, headers = {}, method = "POST", path: at } = {}) {
  const url = new URL(server.url);
  const text =
    typeof body === "string"
      ? body
      : JSON.stringify({ model: MODEL, messages: hi, ...body });
  const reply = new Promise((resolve, reject) => {
    const all = {
      "content-type": "application/json",
      authorization: `Bearer ${INBOUND}`,
      ...headers,
    };
    for (const [key, value] of Object.entries(all)) {
      if (value === undefined) {
        delete all[key];
      }
    }
    const request = http.request(
      {
        host: url.hostname,
        port: url.port,
        path: at ?? url.pathname,
        method,
        headers: all,
        agent: false,
      },
      (response) => {
        const pieces = [];
        response.on("data", (d) => pieces.push(d));
        response.on("end", () => {
          const raw = Buffer.concat(pieces).toString("utf8");
          const json = response.headers["content-type"] === "application/json";
          resolve({
            status: response.statusCode,
            headers: response.headers,
            text: raw,
            body: json ? JSON.parse(raw) : undefined,
          });
        });
        response.on("error", reject);
      },
    );
    request.on("error", reject);
    // Settles whatever else happens; after an answer this does nothing.
    request.on("close", () => reject(new Error("closed without an answer")));
    request.setTimeout(30_000, () => request.destroy(new Error("no answer")));
    request.end(method === "GET" ? undefined : text);
  });
  // A check may await it later; until then a failure is not unhandled.
  reply.catch(() => {});
  return reply;
}

/** An upstream that never stops sending `piece`. */
async function endless(piece) {
  const state = { opened: 0, closed: 0 };
  const server = http.createServer((req, res) => {
    req.resume();
    state.opened += 1;
    res.on("close", () => (state.closed += 1));
    res.writeHead(200, { "content-type": "text/event-stream" });
    const pump = () => {
      if (!res.destroyed) {
        if (res.write(piece)) {
          setImmediate(pump);
        } else {
          res.once("drain", pump);
        }
      }
    };
    pump();
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return {
    state,
    url: `http://127.0.0.1:${server.address().port}/v1`,
    close: () => {
      server.closeAllConnections();
      server.close();
    },
  };
}

/** A raw connection; `text()` is what came back, `ended()` whether it closed. */
async function socket(server, data) {
  const url = new URL(server.url);
  const connection = net.connect(Number(url.port), url.hostname);
  let text = "";
  let ended = false;
  connection.on("data", (d) => (text += d));
  connection.on("error", () => (ended = true));
  connection.on("close", () => (ended = true));
  open.push(() => connection.destroy());
  await new Promise((resolve, reject) => {
    connection.once("connect", resolve);
    connection.once("close", () => reject(new Error("could not connect")));
  });
  connection.write(data);
  return { connection, text: () => text, ended: () => ended };
}

const head = (server, length) =>
  `POST /v1/chat/completions HTTP/1.1\r\nHost: ${new URL(server.url).host}\r\n` +
  `Authorization: Bearer ${INBOUND}\r\nContent-Type: application/json\r\n` +
  `Content-Length: ${length}\r\n\r\n`;

/** Runs `action`, which must take between `least` and `most` milliseconds. */
async function takes(least, most, what, action) {
  const started = Date.now();
  const result = await action();
  const elapsed = Date.now() - started;
  assert.ok(
    elapsed >= least && elapsed <= most,
    `${what} took ${elapsed} ms, expected ${least} to ${most}`,
  );
  return result;
}

const tests = [];
const test = (name, body) => tests.push({ name, body });
const open = [];

async function setup(script = ok, args = [], options = {}) {
  const upstream = await fakeUpstream(
    typeof script === "function" ? script : () => script,
  );
  const server = await startRust("groq", upstream.url, { args, ...options });
  open.push(upstream.close, server.stop);
  return { upstream, server };
}
async function against(upstream, args = []) {
  const server = await startRust("groq", upstream.url, { args });
  open.push(upstream.close, server.stop);
  return server;
}

for (const status of [302, 307]) {
  test(`a ${status} redirect is not followed`, async () => {
    const elsewhere = await fakeUpstream(() => ok);
    open.push(elsewhere.close);
    const location = `${elsewhere.url.replace("127.0.0.1", "localhost")}/chat/completions`;
    for (const mode of [[], ["--ts-compat"]]) {
      const { upstream, server } = await setup(
        { status, headers: { location }, body: {} },
        mode,
      );
      const plain = await send(server);
      assert.equal(plain.status, 502);
      assert.equal(plain.body.error.code, "UPSTREAM_REDIRECT");
      await send(server, { body: { stream: true } });
      assert.equal(upstream.calls.length, 2);
    }
    assert.equal(elsewhere.calls.length, 0);
  });
}

test("a caller needs the inbound token", async () => {
  const { upstream, server } = await setup();
  for (const headers of [
    { authorization: undefined },
    { authorization: "Bearer wrong-key-not-real" },
    { authorization: `Basic ${INBOUND}` },
    { authorization: `Bearer ${INBOUND}x` },
    { "x-neurolink-inbound-token": "wrong" },
  ]) {
    const reply = await send(server, { headers });
    assert.equal(reply.status, 401);
    assert.equal(reply.headers["x-neurolink-inbound-auth"], "required");
    assert.equal(reply.body.error.type, "authentication_error");
  }
  assert.equal(upstream.calls.length, 0);
  const dedicated = await send(server, {
    headers: {
      authorization: undefined,
      "x-neurolink-inbound-token": INBOUND,
    },
  });
  assert.equal(dedicated.status, 200);
  assert.ok(!server.log().includes(INBOUND));
});

test("refused callers do not keep their connections", async () => {
  const { server } = await setup(ok, ["--max-connections", "8"]);
  const { host } = new URL(server.url);
  const stranger = (extra) =>
    `POST /v1/chat/completions HTTP/1.1\r\nHost: ${host}\r\n${extra}\r\n`;
  const held = [];
  for (const extra of [
    "Content-Length: 0\r\n",
    "Content-Length: 100\r\n",
    "Origin: http://evil.example\r\nContent-Length: 0\r\n",
  ]) {
    for (let i = 0; i < 3; i++) {
      held.push(await socket(server, stranger(extra)));
    }
  }
  await until(() => held.every((c) => c.ended()), 3000, "the close");
  assert.ok(held.every((c) => /^HTTP\/1\.1 40[13]/.test(c.text())));
  assert.equal((await send(server)).status, 200);
  held.forEach((c) => c.connection.destroy());
});

test("a browser page cannot spend the key", async () => {
  const { upstream, server } = await setup(ok, ["--insecure-no-auth"], {
    token: null,
  });
  const { port } = new URL(server.url);
  const refused = [
    [{ "content-type": "text/plain" }, 415],
    [{ "content-type": undefined }, 415],
    [{ origin: "http://evil.example" }, 403],
    [{ origin: "null" }, 403],
    [{ host: "evil.example" }, 403],
    [{ host: `evil.example:${port}` }, 403],
  ];
  for (const [headers, status] of refused) {
    const reply = await send(server, { headers });
    assert.equal(reply.status, status, JSON.stringify(headers));
    assert.ok(reply.body.error.message);
  }
  assert.equal(upstream.calls.length, 0);
  const local = await send(server, {
    headers: {
      host: `localhost:${port}`,
      "content-type": "application/json; charset=utf-8",
    },
  });
  assert.equal(local.status, 200);
});

test("listed hosts and origins are accepted", async () => {
  const { server } = await setup(ok, [
    "--allow-host",
    "api.internal.test",
    "--allow-origin",
    "https://app.example",
  ]);
  const reply = await send(server, {
    headers: { host: "api.internal.test", origin: "https://app.example" },
  });
  assert.equal(reply.status, 200);
});

test("it does not start without a token unless told to", async () => {
  const home = mkdtempSync(path.join(tmpdir(), "nl-start-"));
  const empty = path.join(home, "empty-token");
  writeFileSync(empty, "\n", { mode: 0o600 });
  const start = (extra) =>
    spawnSync(
      rustBinary(),
      ["--rules-dir", rulesDir, "--provider", "groq", ...extra],
      {
        env: cleanEnv("groq", "http://127.0.0.1:9/v1", home),
        encoding: "utf8",
        timeout: 10_000,
      },
    );
  for (const extra of [[], ["--inbound-token-file", empty]]) {
    const result = start(["--listen", "127.0.0.1:0", ...extra]);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /inbound token/);
    assert.ok(!result.stderr.includes(KEY));
  }
  const file = path.join(home, "token");
  writeFileSync(file, "file-token-not-real\n", { mode: 0o600 });
  const { server } = await setup(ok, ["--inbound-token-file", file], {
    token: null,
  });
  const reply = await send(server, {
    headers: { authorization: "Bearer file-token-not-real" },
  });
  assert.equal(reply.status, 200);
});

const big = sse(chunk({ content: "x".repeat(4000) }));

test("an endless reply is cut off and the upstream closed", async () => {
  for (const stream of [false, true]) {
    const upstream = await endless(big);
    const server = await against(upstream, [
      "--max-reply-bytes",
      "1000000",
      "--max-stream-bytes",
      "1000000",
    ]);
    const reply = await send(server, { body: { stream } });
    assert.equal(reply.status, stream ? 200 : 502);
    assert.match(reply.text, /UPSTREAM_REPLY_TOO_LARGE/);
    assert.ok(reply.text.length < 2_000_000);
    await until(() => upstream.state.closed === 1, 5000, "upstream close");
  }
});

test("an endless event is cut off", async () => {
  const upstream = await endless("data: " + "x".repeat(8000));
  const server = await against(upstream, ["--max-event-bytes", "100000"]);
  const reply = await send(server);
  assert.equal(reply.status, 502);
  assert.equal(reply.body.error.code, "UPSTREAM_EVENT_TOO_LARGE");
  await until(() => upstream.state.closed === 1, 5000, "upstream close");
});

test("a caller that stops reading is dropped", async () => {
  const upstream = await endless(big);
  const server = await against(upstream, [
    "--write-timeout-ms",
    "1000",
    "--max-stream-bytes",
    "4000000000",
  ]);
  const body = JSON.stringify({ model: MODEL, messages: hi, stream: true });
  const caller = await socket(server, head(server, body.length) + body);
  caller.connection.pause();
  await until(() => upstream.state.opened === 1, 5000, "the upstream call");
  await takes(700, 6000, "dropping the caller", () =>
    until(() => upstream.state.closed === 1, 15_000, "upstream close"),
  );
  caller.connection.destroy();
});

test("unfinished request headers are dropped", async () => {
  const { server } = await setup(ok, ["--header-timeout-ms", "700"]);
  await takes(500, 4000, "the close", async () => {
    const caller = await socket(
      server,
      "POST /v1/chat/completions HTTP/1.1\r\n",
    );
    await until(caller.ended, 5000, "the close");
  });
});

test("an unfinished request body is answered 408", async () => {
  const { upstream, server } = await setup(ok, ["--body-timeout-ms", "700"]);
  const caller = await takes(500, 4000, "the 408", async () => {
    const waiting = await socket(server, head(server, 100) + "{");
    await until(() => waiting.text().includes("408"), 5000, "the 408");
    return waiting;
  });
  assert.match(caller.text(), /request_timeout/);
  assert.equal(upstream.calls.length, 0);
  caller.connection.destroy();
});

test("a body a little over the limit is still answered", async () => {
  const { server } = await setup();
  const reply = await send(server, { body: "x".repeat(12_000_000) });
  assert.equal(reply.status, 413);
});

test("an oversized request, a wrong method and path answer in JSON", async () => {
  const { upstream, server } = await setup(ok, ["--max-request-bytes", "200"]);
  const declared = await socket(server, head(server, 5000));
  await until(() => declared.text().includes("413"), 5000, "the 413");
  declared.connection.destroy();
  const chunked = await send(server, {
    body: "x".repeat(400),
    headers: { "transfer-encoding": "chunked" },
  });
  assert.equal(chunked.status, 413);
  assert.equal(chunked.body.error.type, "invalid_request_error");
  const get = await send(server, { method: "GET" });
  assert.equal(get.status, 405);
  assert.equal(get.headers.allow, "POST");
  assert.ok(get.body.error.message);
  const other = await send(server, { path: "/v1/models" });
  assert.equal(other.status, 404);
  assert.equal(upstream.calls.length, 0);
});

test("requests past the in-flight limit are told to retry", async () => {
  const { upstream, server } = await setup({ hang: true }, [
    "--max-in-flight",
    "1",
    "--upstream-timeout-ms",
    "1500",
  ]);
  const started = Date.now();
  const first = send(server);
  await until(() => upstream.calls.length === 1, 5000, "the first call");
  const second = await send(server);
  assert.equal(second.status, 503);
  assert.equal(second.headers["retry-after"], "1");
  assert.equal(second.body.error.code, "overloaded");
  assert.equal((await first).status, 504);
  assert.ok(Date.now() - started < 4500, "the idle limit came late");
  const again = await takes(1300, 4500, "the idle limit", () => send(server));
  assert.equal(again.status, 504);
});

test("connections past the limit wait their turn", async () => {
  const { server } = await setup(ok, [
    "--max-connections",
    "1",
    "--header-timeout-ms",
    "1000",
  ]);
  const holder = await socket(server, "POST ");
  const reply = await takes(500, 4000, "the wait", () => send(server));
  assert.equal(reply.status, 200);
  holder.connection.destroy();
});

test("an upstream failure before any output keeps its status", async () => {
  for (const status of [401, 429]) {
    const { server } = await setup({ status, body: {} }, [
      "--retry-delay-ms",
      "0",
    ]);
    const reply = await send(server, { body: { stream: true } });
    assert.equal(reply.status, status);
    assert.equal(reply.headers["content-type"], "application/json");
    assert.ok(reply.body.error.type);
  }
});

/** A short heartbeat, so that "past it" takes no real waiting. */
const BEAT = ["--keep-alive-ms", "300"];

test("a failure after long retries keeps its status", async () => {
  const { upstream, server } = await setup({ status: 500, body: {} }, [
    ...BEAT,
    "--retry-delay-ms",
    "600",
  ]);
  const reply = await takes(1200, 5000, "the retries", () =>
    send(server, { body: { stream: true } }),
  );
  assert.equal(upstream.calls.length, 3);
  assert.equal(reply.status, 500);
  assert.equal(reply.headers["content-type"], "application/json");
});

test("a deadline before the upstream accepts is a 504", async () => {
  const { server } = await setup({ hang: true }, [
    ...BEAT,
    "--request-timeout-ms",
    "1500",
  ]);
  const reply = await takes(1300, 4500, "the deadline", () =>
    send(server, { body: { stream: true } }),
  );
  assert.equal(reply.status, 504);
  assert.equal(reply.headers["content-type"], "application/json");
});

test("a failure long after acceptance is an error frame", async () => {
  const { server } = await setup({ raw: "", idle: true }, [
    ...BEAT,
    "--upstream-timeout-ms",
    "1500",
  ]);
  const reply = await takes(1300, 4500, "the idle limit", () =>
    send(server, { body: { stream: true } }),
  );
  assert.equal(reply.status, 200);
  assert.match(reply.text, /: keep-alive\n\n/);
  assert.match(reply.text, /data: \{"error":/);
  assert.ok(!reply.text.includes("[DONE]"));
});

test("a caller that leaves before acceptance ends the call", async () => {
  for (const mode of [[], ["--ts-compat"]]) {
    const { upstream, server } = await setup({ hang: true }, [
      ...BEAT,
      ...mode,
    ]);
    const body = JSON.stringify({ model: MODEL, messages: hi, stream: true });
    const caller = await socket(server, head(server, body.length) + body);
    await until(() => upstream.calls.length === 1, 5000, "the upstream call");
    await sleep(900);
    // The TypeScript route answers at once; the default mode says nothing yet.
    assert.equal(caller.text().startsWith("HTTP/1.1 200"), mode.length > 0);
    assert.equal(caller.text() === "", mode.length === 0);
    assert.equal(await upstream.connections(), 1);
    caller.connection.destroy();
    await until(
      async () => (await upstream.connections()) === 0,
      2000,
      "upstream close",
    );
  }
});

test("what the OpenAI API accepts is accepted and forwarded", async () => {
  const { upstream, server } = await setup();
  const call = {
    id: "c1",
    type: "function",
    function: { name: "get_weather", arguments: "{}" },
  };
  const parts = (text) => [{ type: "text", text }];
  const messages = [
    { role: "system", content: parts("s") },
    { role: "user", content: "w?" },
    { role: "assistant", content: null, refusal: null, tool_calls: [call] },
    { role: "tool", tool_call_id: "c1", content: parts("sunny") },
  ];
  const reply = await send(server, {
    body: {
      messages,
      tools: [weather],
      user: "u-1",
      parallel_tool_calls: false,
    },
  });
  assert.equal(reply.status, 200);
  const sent = upstream.calls[0].body;
  assert.equal(sent.user, "u-1");
  assert.equal(sent.parallel_tool_calls, false);
  assert.deepEqual(sent.messages[0].content, parts("s"));
  assert.deepEqual(sent.messages[3].content, parts("sunny"));
  assert.ok(!("refusal" in sent.messages[2]));
  for (const body of [
    { parallel_tool_calls: true },
    { user: 1 },
    { messages: [{ role: "assistant", content: "x", refusal: "no" }] },
  ]) {
    assert.equal((await send(server, { body })).status, 400);
  }
});

test("usage the upstream did not send is left out", async () => {
  const { server } = await setup({
    chunks: [chunk({ content: "a" }), chunk({}, "stop")],
  });
  const plain = await send(server);
  assert.equal(plain.status, 200);
  assert.ok(!("usage" in plain.body));
  const streamed = await send(server, {
    body: { stream: true, stream_options: { include_usage: true } },
  });
  assert.ok(!streamed.text.includes('"usage"'));
  assert.ok(streamed.text.endsWith("data: [DONE]\n\n"));
});

test("[DONE] ends the reply though the connection stays open", async () => {
  const raw = [chunk({ content: "a" }), chunk({}, "stop"), usageChunk]
    .map(sse)
    .join("");
  const { server } = await setup(
    { raw: `${raw}data: [DONE]\n\n`, idle: true },
    ["--upstream-timeout-ms", "5000"],
  );
  for (const stream of [false, true]) {
    const started = Date.now();
    const reply = await send(server, { body: { stream } });
    assert.equal(reply.status, 200);
    assert.ok(Date.now() - started < 3000);
    assert.ok(!reply.text.includes('"error"'));
  }
});

test("many tools are refused at once", async () => {
  const { upstream, server } = await setup();
  const named = (n) => ({ type: "function", function: { name: `t${n}` } });
  const started = Date.now();
  const many = await send(server, {
    body: { tools: Array.from({ length: 20_000 }, (_, i) => named(i)) },
  });
  assert.equal(many.status, 400);
  assert.match(many.body.error.message, /At most 128/);
  assert.ok(Date.now() - started < 3000);
  const twice = await send(server, { body: { tools: [named(1), named(1)] } });
  assert.match(twice.body.error.message, /Duplicate/);
  const most = await send(server, {
    body: { tools: Array.from({ length: 128 }, (_, i) => named(i)) },
  });
  assert.equal(most.status, 200);
  assert.equal(upstream.calls.length, 1);
});

test("a body of countless values is refused without being built", async () => {
  const { upstream, server } = await setup();
  const rss = () =>
    Number(execFileSync("/bin/ps", ["-o", "rss=", "-p", server.child.pid])) /
    1024;
  const junk = `[${"[],".repeat(3_400_000)}[]]`;
  const reply = await send(server, {
    body: `{"model":"${MODEL}","messages":${JSON.stringify(hi)},"x":${junk}}`,
  });
  assert.equal(reply.status, 400);
  assert.match(reply.body.error.message, /too many JSON values/);
  assert.ok(rss() < 80, `resident ${Math.round(rss())} MB`);
  assert.equal(upstream.calls.length, 0);
  // Punctuation inside a string is not a value.
  const text = await send(server, {
    body: { messages: [{ role: "user", content: '[{,"'.repeat(200_000) }] },
  });
  assert.equal(text.status, 200);
});

/** An upstream that sends a little text for as long as it is read. */
async function trickle() {
  const state = { opened: 0, closed: 0 };
  const server = http.createServer((req, res) => {
    req.resume();
    state.opened += 1;
    res.writeHead(200, { "content-type": "text/event-stream" });
    const timer = setInterval(
      () => res.write(sse(chunk({ content: "a" }))),
      100,
    );
    res.on("close", () => {
      clearInterval(timer);
      state.closed += 1;
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return {
    state,
    url: `http://127.0.0.1:${server.address().port}/v1`,
    close: () => {
      server.closeAllConnections();
      server.close();
    },
  };
}

test("a request has a total deadline", async () => {
  for (const stream of [false, true]) {
    const upstream = await trickle();
    const server = await against(upstream, ["--request-timeout-ms", "1500"]);
    const reply = await takes(1300, 4500, "the deadline", () =>
      send(server, { body: { stream } }),
    );
    assert.equal(reply.status, stream ? 200 : 504);
    if (stream) {
      assert.match(reply.text, /"error"/);
      assert.ok(!reply.text.includes("[DONE]"));
    }
    await until(() => upstream.state.closed === 1, 3000, "upstream close");
  }
});

test("the deadline reaches a caller that has fallen behind", async () => {
  for (const mode of [[], ["--ts-compat"]]) {
    const upstream = await endless(big);
    const server = await against(upstream, [
      ...mode,
      "--request-timeout-ms",
      "1500",
      "--max-stream-bytes",
      "4000000000",
    ]);
    const body = JSON.stringify({ model: MODEL, messages: hi, stream: true });
    const caller = await socket(server, head(server, body.length) + body);
    caller.connection.pause();
    await until(() => upstream.state.opened === 1, 5000, "the upstream call");
    // The queue is full long before the deadline, which still ends the call.
    await takes(1000, 4500, "the deadline", () =>
      until(() => upstream.state.closed === 1, 8000, "upstream close"),
    );
    caller.connection.resume();
    // The last chunk of a complete HTTP reply.
    const end = "\r\n0\r\n\r\n";
    await until(() => caller.text().endsWith(end), 10_000, "the end");
    const tail = caller.text().slice(-400);
    assert.ok(tail.includes('data: {"error":'), "no error frame at the end");
    assert.ok(!caller.text().includes("[DONE]"));
    caller.connection.destroy();
  }
});

test("a stream cut by shutdown does not look complete", async () => {
  const upstream = await trickle();
  const server = await against(upstream);
  const body = JSON.stringify({ model: MODEL, messages: hi, stream: true });
  const caller = await socket(server, head(server, body.length) + body);
  await until(() => caller.text().includes("data: "), 5000, "the first frame");
  server.child.kill("SIGTERM");
  await takes(9000, 14_000, "the drain", () =>
    until(caller.ended, 20_000, "the close"),
  );
  assert.ok(!caller.text().includes("[DONE]"));
  assert.ok(!caller.text().endsWith("\r\n0\r\n\r\n"));
});

test("SIGTERM lets open requests finish", async () => {
  let opened = false;
  const slow = http.createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      opened = true;
      setTimeout(() => {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.end(sse(chunk({ content: "a" }, "stop")) + "data: [DONE]\n\n");
      }, 700);
    });
  });
  await new Promise((r) => slow.listen(0, "127.0.0.1", r));
  const server = await against({
    url: `http://127.0.0.1:${slow.address().port}/v1`,
    close: () => slow.close(),
  });
  const exit = new Promise((r) =>
    server.child.on("exit", (code, signal) => r({ code, signal })),
  );
  const pending = send(server).catch((error) => ({ status: error.message }));
  await until(() => opened, 5000, "the upstream call");
  server.child.kill("SIGTERM");
  assert.equal((await pending).status, 200);
  assert.deepEqual(await exit, { code: 0, signal: null });
});

test("a differential run that compares nothing fails", async () => {
  const result = spawnSync(
    process.execPath,
    [path.join(here, "run.mjs"), "--only", "no such case anywhere"],
    { encoding: "utf8", env: process.env, timeout: 30_000 },
  );
  assert.equal(result.status, 1);
  assert.match(result.stdout, /0 of 0 cases compared/);
});

let failed = 0;
for (const { name, body } of tests) {
  try {
    await limited(90_000, "the check", body);
    console.log(`ok    ${name}`);
  } catch (error) {
    failed += 1;
    console.log(
      `FAIL  ${name}\n      ${error.message.split("\n").slice(0, 8).join("\n      ")}`,
    );
  } finally {
    open.splice(0).forEach((close) => close());
  }
}
console.log(`${tests.length - failed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
