/* global AbortSignal */
// Differential run: the same client request to the TypeScript server (built
// dist) and to the Rust server in --ts-compat mode, each with its own fake
// upstream playing the same script.
//
//   NL_SERVER_BIN=<binary> npx tsx rust/nl-server/parity/run.mjs
//     [--only <substring>] [--fast] [--verbose]
//     [--control wrong-fact | wrong-mode]
//
// Normalised, because they differ by design:
//   - response `id` (random; checked for its shape and, in a stream, for being
//     the same on every chunk) and `created` (a clock; checked to be recent);
//   - the TypeScript adapter wraps a JSON success as {data, metadata}; `data`
//     is compared (the route itself returns that object);
//   - `: keep-alive` comment lines are not compared;
//   - of the response headers only content-type, cache-control and whether
//     the body is chunked are compared; the rest are the TypeScript adapter's;
//   - of the upstream request headers only method, path, content-type,
//     authorization (key masked) and x-api-key are compared.
import { cpSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { cases, MODEL, ok } from "./cases.mjs";
import { fakeUpstream, KEY, rulesDir, startRust, startTs } from "./lib.mjs";

const flag = (name) => process.argv.includes(name);
const value = (name) => {
  const i = process.argv.indexOf(name);
  return i < 0 ? undefined : process.argv[i + 1];
};
const control = value("--control");
const selected = cases
  .map((c, index) => ({
    ...c,
    model: `${c.family ?? MODEL}-case${index}`,
  }))
  .filter((c) => !value("--only") || c.name.includes(value("--only")))
  .filter((c) => !(flag("--fast") && (c.slow || c.gaps?.[0] >= 10000)));

/** A copy of the facts with one finish reason mapped wrongly. */
function wrongFacts() {
  const dir = mkdtempSync(path.join(tmpdir(), "nl-wrong-facts-"));
  cpSync(rulesDir, dir, {
    recursive: true,
    filter: (src) => !/\.[cm]?tsx?$/.test(src),
  });
  const file = path.join(dir, "rules/proxy.json");
  const rules = JSON.parse(readFileSync(file, "utf8"));
  rules.finishReasons.toOpenAI.map.length = "stop";
  writeFileSync(file, JSON.stringify(rules));
  return dir;
}

const script = (body, nth) => {
  const found = selected.find((c) => c.model === body.model);
  if (!found) {
    return ok;
  }
  return typeof found.script === "function" ? found.script(nth) : found.script;
};

async function side(start, provider) {
  const upstream = await fakeUpstream(script);
  const server = await start(provider, upstream.url);
  return { upstream, server };
}

const providers = [...new Set(selected.map((c) => c.provider))];
const sides = new Map();
for (const provider of providers) {
  sides.set(provider, {
    ts: await side(startTs, provider),
    rust: await side(
      (p, url) =>
        startRust(p, url, {
          args: control === "wrong-mode" ? [] : ["--ts-compat"],
          rules: control === "wrong-fact" ? wrongFacts() : undefined,
        }),
      provider,
    ),
  });
}

const problems = [];
const ID = /^chatcmpl-[A-Za-z0-9_-]{16}$/;

function normaliseObject(object, ids, label) {
  if (object === null || typeof object !== "object" || !("id" in object)) {
    return object;
  }
  if (!ID.test(object.id)) {
    problems.push(`${label}: id has the wrong shape`);
  }
  ids.add(object.id);
  if (Math.abs(object.created - Date.now() / 1000) > 600) {
    problems.push(`${label}: created is not the current time`);
  }
  return { ...object, id: "ID", created: 0 };
}

async function call({ upstream, server }, testCase, label) {
  const request =
    typeof testCase.request === "string"
      ? testCase.request
      : JSON.stringify({ model: testCase.model, ...testCase.request });
  const response = await fetch(server.url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: "Bearer client-key-not-real",
    },
    body: request,
    signal: AbortSignal.timeout(300_000),
  });
  const type = (response.headers.get("content-type") ?? "").split(";")[0];
  const stream = type === "text/event-stream";
  const headers = {
    contentType: response.headers.get("content-type"),
    cacheControl: response.headers.get("cache-control"),
    chunked: stream ? response.headers.get("transfer-encoding") : undefined,
  };
  const text = await response.text();
  // The framing byte for byte: one `data: ` line per event, each event closed
  // by a blank line, the last one included.
  const events = stream
    ? text.replaceAll(": keep-alive\n\n", "").split("\n\n")
    : [];
  const framing = stream
    ? {
        closed: events.pop() === "",
        events: events.map((e) =>
          e.startsWith("data: ") && !/[\r\n]/.test(e)
            ? "data"
            : `other: ${e.slice(0, 40)}`,
        ),
      }
    : undefined;
  if (
    framing &&
    (!framing.closed || framing.events.some((e) => e !== "data"))
  ) {
    problems.push(`${label}: the stream is framed wrongly`);
  }
  const ids = new Set();
  let body;
  if (type === "text/event-stream") {
    body = text
      .split("\n")
      .filter((line) => line.startsWith("data: "))
      .map((line) => line.slice(6))
      .map((data) =>
        data === "[DONE]"
          ? data
          : normaliseObject(JSON.parse(data), ids, label),
      );
  } else {
    let parsed = JSON.parse(text);
    if (label.endsWith("ts") && parsed.data && parsed.metadata) {
      parsed = parsed.data;
    }
    body = normaliseObject(parsed, ids, label);
  }
  if (ids.size > 1) {
    problems.push(`${label}: the id changes inside one response`);
  }
  const calls = upstream.calls.filter((c) => c.body.model === testCase.model);
  return {
    status: response.status,
    type,
    headers,
    framing,
    body,
    requests: calls.map((c) => ({
      method: c.method,
      path: c.url,
      contentType: c.headers["content-type"],
      authorization: c.headers.authorization?.replace(KEY, "<key>"),
      apiKey: c.headers["x-api-key"]?.replace(KEY, "<key>"),
      body: c.body,
    })),
    gaps: calls.slice(1).map((c, i) => c.at - calls[i].at),
  };
}

/** The first place two values differ. */
function firstDifference(a, b, at) {
  if (isDeepStrictEqual(a, b)) {
    return undefined;
  }
  if (a && b && typeof a === "object" && typeof b === "object") {
    for (const key of new Set([...Object.keys(a), ...Object.keys(b)])) {
      const found = firstDifference(a[key], b[key], `${at}.${key}`);
      if (found) {
        return found;
      }
    }
  }
  const show = (v) => String(JSON.stringify(v)).slice(0, 160);
  return `${at}: ts=${show(a)} rust=${show(b)}`;
}

let different = 0;
let compared = 0;
async function compare(testCase) {
  const pair = sides.get(testCase.provider);
  const [ts, rust] = await Promise.all([
    call(pair.ts, testCase, `${testCase.name} ts`),
    call(pair.rust, testCase, `${testCase.name} rust`),
  ]);
  compared += 1;
  const found = ["status", "type", "headers", "framing", "body", "requests"]
    .map((key) => firstDifference(ts[key], rust[key], key))
    .filter(Boolean);
  if (testCase.gaps) {
    for (const [who, run] of Object.entries({ ts, rust })) {
      const wrong =
        run.gaps.length !== testCase.gaps.length ||
        run.gaps.some(
          (gap, i) =>
            gap < testCase.gaps[i] * 0.95 || gap > testCase.gaps[i] + 4000,
        );
      if (wrong) {
        found.push(`${who} retry gaps ${run.gaps} expected ${testCase.gaps}`);
      }
    }
  }
  if (found.length) {
    different += 1;
    console.log(`DIFF  ${testCase.name}\n      ${found.join("\n      ")}`);
  } else if (flag("--verbose")) {
    console.log(
      `same  ${testCase.name}: ${ts.status}, ${ts.requests.length} upstream call(s), ${Array.isArray(ts.body) ? ts.body.length : 1} payload(s)`,
    );
  }
}

const queue = [...selected];
await Promise.all(
  Array.from({ length: 8 }, async () => {
    while (queue.length) {
      const next = queue.shift();
      try {
        await compare(next);
      } catch (error) {
        problems.push(`${next.name}: ${error.message}`);
      }
    }
  }),
);

for (const pair of sides.values()) {
  for (const { server, upstream } of Object.values(pair)) {
    server.stop();
    upstream.close();
  }
}
for (const problem of problems) {
  console.log(`PROBLEM ${problem}`);
}
console.log(
  `${compared} of ${selected.length} cases compared, ${different} different, ${problems.length} problems${control ? ` (control: ${control})` : ""}`,
);
// A run that compared nothing has shown nothing.
process.exit(
  different || problems.length || !compared || compared !== selected.length
    ? 1
    : 0,
);
