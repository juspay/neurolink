// Processor time per request and memory, TypeScript server against the Rust
// server in --ts-compat (rust) and default (rustDefault) modes, all behind the same fake upstream. Each figure is the median of RUNS runs,
// every run with a fresh server process. The fake upstream and the load
// generator live in this process, so their time is not counted.
//
//   NL_SERVER_BIN=<release binary> npx tsx rust/nl-server/parity/measure.mjs
/* global AbortSignal */
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import os from "node:os";
import { chunk, MODEL, ok, usageChunk } from "./cases.mjs";
import { fakeUpstream, INBOUND, startRust, startTs } from "./lib.mjs";

const RUNS = Number(process.env.RUNS ?? 5);
const REQUESTS = Number(process.env.REQUESTS ?? 2000);
const AT_ONCE = 20;
const WARM_UP = 200;

const long = {
  chunks: [
    ...Array.from({ length: 300 }, (_, i) => chunk({ content: `w${i} ` })),
    chunk({}, "stop"),
    usageChunk,
  ],
};
const kinds = {
  plain: { script: ok, request: { stream: false }, payloads: null },
  stream300: { script: long, request: { stream: true }, payloads: 303 },
};
let script = ok;
const upstream = await fakeUpstream(() => script);

/** An upstream that answers after a pause, so every call is in flight. */
const http = await import("node:http");
const slow = http.createServer((req, res) => {
  req.resume();
  req.on("end", () =>
    setTimeout(() => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(
        long.chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join("") +
          "data: [DONE]\n\n",
      );
    }, 1500),
  );
});
await new Promise((r) => slow.listen(0, "127.0.0.1", r));
const slowUrl = `http://127.0.0.1:${slow.address().port}/v1`;

const ps = (pid, field) =>
  execFileSync("/bin/ps", ["-o", `${field}=`, "-p", String(pid)])
    .toString()
    .trim();
// Linux `ps` gives whole seconds, so there /proc is read, in clock ticks.
const tickMs =
  process.platform === "linux"
    ? 1000 / Number(execFileSync("getconf", ["CLK_TCK"]).toString())
    : null;
/** Cumulative processor time of a process, in milliseconds. */
function cpuMs(pid) {
  if (tickMs) {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    // The fields after the command name, which may hold spaces; user and
    // system time are the 12th and 13th of them.
    const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    return (Number(fields[11]) + Number(fields[12])) * tickMs;
  }
  const parts = ps(pid, "time").split(":").map(Number);
  return parts.reduce((total, part) => total * 60 + part, 0) * 1000;
}
const rssMb = (pid) => Number(ps(pid, "rss")) / 1024;

async function one(url, kind) {
  const response = await fetch(url, {
    method: "POST",
    signal: AbortSignal.timeout(60_000),
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${INBOUND}`,
    },
    body: JSON.stringify({
      model: MODEL,
      messages: [{ role: "user", content: "hi" }],
      ...kind.request,
    }),
  });
  const text = await response.text();
  const complete = kind.payloads
    ? text.split("\ndata: ").length === kind.payloads &&
      text.endsWith("data: [DONE]\n\n")
    : text.includes('"Hello"');
  if (response.status !== 200 || !complete) {
    throw new Error(`bad reply (status ${response.status})`);
  }
}

async function many(url, kind, total, atOnce) {
  let left = total;
  await Promise.all(
    Array.from({ length: atOnce }, async () => {
      while (left-- > 0) {
        await one(url, kind);
      }
    }),
  );
}

const servers = {
  ts: (url) => startTs("groq", url),
  rust: (url) => startRust("groq", url, { args: ["--ts-compat"] }),
  rustDefault: (url) => startRust("groq", url),
};
const median = (list) => [...list].sort((a, b) => a - b)[list.length >> 1];
const round = (n) => Math.round(n * 1000) / 1000;
const figures = {};
const record = (name, value) => (figures[name] ??= []).push(value);
const load = () =>
  os
    .loadavg()
    .map((n) => Math.round(n))
    .join(" ");

console.log(`cores ${os.cpus().length}, load before: ${load()}`);
for (let run = 0; run < RUNS; run++) {
  // Sides take turns, so a change in machine load falls on both.
  for (const [side, start] of Object.entries(servers)) {
    for (const [name, kind] of Object.entries(kinds)) {
      script = kind.script;
      const server = await start(upstream.url);
      const { pid } = server.child;
      await new Promise((r) => setTimeout(r, 1000));
      record(`${side} ready MB`, rssMb(pid));
      await many(server.url, kind, WARM_UP, AT_ONCE);
      const before = cpuMs(pid);
      await many(server.url, kind, REQUESTS, AT_ONCE);
      record(
        `${side} ${name} cpu ms/request`,
        (cpuMs(pid) - before) / REQUESTS,
      );
      upstream.calls.length = 0;
      server.stop();
    }
    const server = await start(slowUrl);
    const { pid } = server.child;
    await new Promise((r) => setTimeout(r, 1000));
    let peak = rssMb(pid);
    const sampler = setInterval(() => (peak = Math.max(peak, rssMb(pid))), 50);
    for (let wave = 0; wave < 4; wave++) {
      await many(server.url, kinds.stream300, 50, 50);
    }
    clearInterval(sampler);
    record(`${side} peak MB, 50 at once`, peak);
    server.stop();
  }
  console.log(`run ${run + 1} done, load ${load()}`);
}

for (const [name, list] of Object.entries(figures)) {
  console.log(
    `${name}: median ${round(median(list))} (min ${round(Math.min(...list))}, max ${round(Math.max(...list))}, n=${list.length})`,
  );
}
for (const side of ["rust", "rustDefault"]) {
  for (const [name, limit] of [
    ["plain cpu ms/request", 1 / 3],
    ["stream300 cpu ms/request", 1 / 3],
    ["peak MB, 50 at once", 1 / 5],
  ]) {
    const ratio =
      median(figures[`${side} ${name}`]) / median(figures[`ts ${name}`]);
    console.log(
      `${side} ${name}: /ts = ${round(ratio)}, limit ${round(limit)}, ${ratio <= limit ? "met" : "NOT met"}`,
    );
  }
}
upstream.close();
slow.close();
process.exit(0);
