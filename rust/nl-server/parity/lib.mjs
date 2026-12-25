/* global setImmediate */
// Shared by the differential driver and the measurements: the fake upstream and
// the two servers. Everything listens on 127.0.0.1 and uses made-up keys.
import { spawn } from "node:child_process";
import { mkdtempSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const here = path.dirname(fileURLToPath(import.meta.url));
export const rulesDir = path.resolve(here, "../../../src/lib/providers");
export const KEY = "sk-test-not-real";
/** What a caller presents to the Rust server. */
export const INBOUND = "client-key-not-real";

export function rustBinary() {
  const bin = process.env.NL_SERVER_BIN;
  if (!bin) {
    throw new Error("set NL_SERVER_BIN to the nl-server release binary");
  }
  // The servers start in a temporary directory, so a relative path is
  // resolved here.
  return path.resolve(bin);
}

export const freePort = () =>
  new Promise((resolve) => {
    const probe = net.createServer();
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });

/** Runs `action`, and fails if it has not settled after `ms` milliseconds. */
export async function limited(ms, what, action) {
  let timer;
  const late = new Promise((_, reject) => {
    timer = setTimeout(
      () => reject(new Error(`${what} was not over within ${ms} ms`)),
      ms,
    );
  });
  try {
    return await Promise.race([action(), late]);
  } finally {
    clearTimeout(timer);
  }
}

/** A fake OpenAI-compatible upstream. `reply(body, nth)` scripts each call. */
export async function fakeUpstream(reply) {
  const calls = [];
  const counts = new Map();
  const server = http.createServer((req, res) => {
    const pieces = [];
    req.on("data", (d) => pieces.push(d));
    req.on("end", () => {
      const body = JSON.parse(Buffer.concat(pieces).toString("utf8"));
      const nth = counts.get(body.model) ?? 0;
      counts.set(body.model, nth + 1);
      calls.push({
        at: Date.now(),
        method: req.method,
        url: req.url,
        headers: req.headers,
        body,
      });
      send(req, res, reply(body, nth));
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return {
    url: `http://127.0.0.1:${server.address().port}/v1`,
    calls,
    connections: () =>
      new Promise((r) => server.getConnections((_, n) => r(n))),
    close: () => {
      server.closeAllConnections();
      server.close();
    },
  };
}

function send(req, res, script) {
  if (script.destroy) {
    req.socket.destroy();
  } else if (script.hang) {
    // Never answers.
  } else if (script.status) {
    res.writeHead(script.status, {
      "content-type": "application/json",
      ...script.headers,
    });
    res.end(
      typeof script.body === "string"
        ? script.body
        : JSON.stringify(script.body),
    );
  } else {
    res.writeHead(200, { "content-type": "text/event-stream" });
    const text = script.raw ?? sse(script.chunks);
    if (script.idle) {
      res.write(text);
    } else if (script.reset) {
      res.write(text, () => setTimeout(() => req.socket.destroy(), 100));
    } else if (script.pieces) {
      const bytes = Buffer.from(text);
      let at = 0;
      const next = () => {
        if (at >= bytes.length) {
          res.end();
          return;
        }
        res.write(bytes.subarray(at, at + script.pieces));
        at += script.pieces;
        setImmediate(next);
      };
      next();
    } else {
      res.end(text);
    }
  }
}

export const sse = (chunks) =>
  chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join("") +
  "data: [DONE]\n\n";

/** Environment for a server under test: nothing from the caller's shell. */
export function cleanEnv(provider, upstreamUrl, home) {
  const upper = provider.toUpperCase().replaceAll("-", "_");
  return {
    PATH: process.env.PATH,
    HOME: home,
    [`${upper}_API_KEY`]: KEY,
    [`${upper}_BASE_URL`]: upstreamUrl,
  };
}

const running = new Set();
// No server outlives the script that started it.
process.on("exit", () => running.forEach((child) => child.kill("SIGKILL")));

function launch(command, args, env, cwd) {
  const child = spawn(command, args, {
    env,
    cwd,
    stdio: ["ignore", "pipe", "pipe"],
  });
  running.add(child);
  let log = "";
  const ready = new Promise((resolve, reject) => {
    child.on("error", reject);
    const take = (chunk) => {
      log = (log + chunk).slice(-200_000);
      // The newline shows the port is whole: a chunk can end inside it.
      const match = log.match(/listening on (http:\/\/127\.0\.0\.1:\d+)\r?\n/);
      if (match) {
        resolve({
          url: `${match[1]}/v1/chat/completions`,
          child,
          log: () => log,
          stop: () => child.kill("SIGKILL"),
        });
      }
    };
    child.stdout.on("data", take);
    child.stderr.on("data", take);
    child.on("exit", (code) =>
      reject(new Error(`server exited with ${code}: ${log.slice(-2000)}`)),
    );
  });
  return limited(30_000, "starting a server", () => ready).catch((error) => {
    child.kill("SIGKILL");
    throw error;
  });
}

const emptyHome = () => mkdtempSync(path.join(tmpdir(), "nl-parity-"));

export async function startTs(provider, upstreamUrl) {
  const home = emptyHome();
  const env = {
    ...cleanEnv(provider, upstreamUrl, home),
    PARITY_PROVIDER: provider,
    PARITY_PORT: String(await freePort()),
  };
  return launch(
    process.execPath,
    [path.join(here, "ts-server.mjs")],
    env,
    home,
  );
}

export function startRust(
  provider,
  upstreamUrl,
  { args = [], rules, token = INBOUND } = {},
) {
  const home = emptyHome();
  return launch(
    rustBinary(),
    [
      "--rules-dir",
      rules ?? rulesDir,
      "--provider",
      provider,
      "--listen",
      "127.0.0.1:0",
      ...args,
    ],
    {
      ...cleanEnv(provider, upstreamUrl, home),
      ...(token ? { NEUROLINK_PROXY_INBOUND_TOKEN: token } : {}),
    },
    home,
  );
}
