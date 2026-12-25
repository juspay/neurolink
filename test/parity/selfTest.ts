/**
 * Proves the harness can fail, and that its own handling holds. Everything it
 * writes is in a temp directory it makes; committed cases are only read.
 */
import { spawn, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { comparable, differences, normalize, scriptedBy } from "./compare.js";
import { type ScriptedReply, startFakeProvider } from "./fakeProvider.js";

const here = fileURLToPath(new URL(".", import.meta.url));
const root = mkdtempSync(join(tmpdir(), "neurolink-parity-selftest-"));

type Case = {
  replies: Array<{
    json?: {
      choices: Array<{ message: { content: string } }>;
      usage: { completion_tokens: number };
    };
  }>;
  expected: {
    requests: Array<{ body: { model: string } }>;
    result: { content: string };
  };
};

function folder(name: string): string {
  const path = join(root, name);
  mkdirSync(path);
  return path;
}

function copy(to: string, name: string, edit?: (parityCase: Case) => void) {
  const parityCase = JSON.parse(
    readFileSync(join(here, "cases", name), "utf8"),
  );
  edit?.(parityCase);
  writeFileSync(join(to, name), JSON.stringify(parityCase));
}

function record(cases: string, flags: string[] = [], cwd?: string) {
  return spawnSync(
    process.execPath,
    [...process.execArgv, join(here, "record.ts"), "--cases", cases, ...flags],
    { encoding: "utf8", cwd },
  );
}

const failures: string[] = [];
function check(what: string, held: boolean): void {
  if (!held) {
    failures.push(what);
  }
}

/**
 * True when the run compared `name`, reached that verdict and ended as a run
 * does: with its summary and the status its verdicts call for. An exit status
 * alone does not show this: a case that could not run also fails the run.
 */
function verdict(
  run: ReturnType<typeof record>,
  name: string,
  word: "OK" | "DIFF",
  at?: string,
): boolean {
  const lines = run.stderr.split("\n");
  const index = lines.findIndex(
    (line) => line === `OK ${name}` || line.startsWith(`DIFF ${name} (`),
  );
  return (
    !/^ERROR /m.test(run.stderr) &&
    / cases ran \(/.test(run.stderr) &&
    run.status === (/^DIFF /m.test(run.stderr) ? 1 : 0) &&
    index >= 0 &&
    lines[index].startsWith(`${word} `) &&
    (!at || run.stderr.includes(`  ${at}: `))
  );
}

/** True when the case failed to run, for the stated reason. */
function stopped(
  run: ReturnType<typeof record>,
  name: string,
  reason: string,
): boolean {
  return (
    run.status === 1 &&
    run.stderr.includes(`ERROR ${name}: `) &&
    run.stderr.includes(reason) &&
    !/^(OK|DIFF) /m.test(run.stderr)
  );
}

/** True when the run refused to start, for the stated reason. */
function refused(run: ReturnType<typeof record>, reason: string): boolean {
  return (
    run.status === 2 &&
    run.stderr.includes(reason) &&
    !/^(OK|DIFF) /m.test(run.stderr)
  );
}

// Two broken copies and one left alone.
const broken = folder("broken");
copy(broken, "sdk-generate-plain.json");
// One field of the provider's reply changes: the caller's result must differ.
copy(broken, "sdk-generate-max-tokens.json", (parityCase) => {
  const reply = parityCase.replies[0].json;
  if (reply) {
    reply.usage.completion_tokens += 1;
  }
});
// One field of the expected wire request changes.
copy(broken, "http-chat-plain.json", (parityCase) => {
  parityCase.expected.requests[0].body.model = "another-model";
});
const run = record(broken);
process.stderr.write(run.stderr);
check("the run with two broken copies fails", run.status === 1);
check(
  "the unchanged copy matches",
  verdict(run, "sdk-generate-plain.json", "OK"),
);
check(
  "a changed provider reply is found",
  verdict(run, "sdk-generate-max-tokens.json", "DIFF", "$.result.usage.output"),
);
check(
  "a changed expected request is found",
  verdict(run, "http-chat-plain.json", "DIFF", "$.requests.0.body.model"),
);

// A relative --cases path, from a directory other than the repository.
const relative = record(".", ["--only", "sdk-generate-plain"], broken);
check(
  "a relative case folder is read",
  verdict(relative, "sdk-generate-plain.json", "OK") && relative.status === 0,
);

// A foreign runtime may not rewrite the records, and SDK cases may not fall
// back to TypeScript when only a server is given.
check(
  "--update is refused with --server",
  refused(
    record(broken, ["--update", "--server", "unused"]),
    "--update records the TypeScript path only",
  ),
);
check(
  "SDK cases do not fall back to TypeScript",
  refused(
    record(broken, ["--only", "sdk-", "--server", "unused"]),
    "no cases to run",
  ),
);
for (const jobs of ["0", "-1", "0.5"]) {
  check(
    `--jobs=${jobs} is refused`,
    refused(record(broken, [`--jobs=${jobs}`]), "--jobs takes"),
  );
}

for (const flag of ["--server", "--runner"]) {
  check(
    `an empty ${flag} is refused`,
    refused(record(broken, [flag, ""]), "take a command"),
  );
}

// The fake provider itself, which needs no runtime under test.
async function provided(
  replies: ScriptedReply[],
  use: (call: (abortAfter?: number) => Promise<string>) => Promise<void>,
) {
  const fake = await startFakeProvider(replies);
  let type = "";
  try {
    await use(async (abortAfter) => {
      const response = await fetch(`${fake.url}/v1/chat/completions`, {
        method: "POST",
        body: "{}",
        ...(abortAfter ? { signal: AbortSignal.timeout(abortAfter) } : {}),
      });
      type = response.headers.get("content-type") ?? "";
      return response.text();
    });
  } catch {
    // What was wanted did not arrive; the checks below say so.
  }
  await fake.close();
  return { requests: fake.requests, type };
}
const pause = (ms: number) => new Promise((done) => setTimeout(done, ms));

let body = "";
await provided([{ sse: [null] }], async (call) => {
  body = await call();
});
check("a null frame is sent", body === "data: null\n\ndata: [DONE]\n\n");
await provided([{ json: null }], async (call) => {
  body = await call();
});
check("a null body is sent", body === "null");
const noStream = await provided(
  [{ sse: null as unknown as undefined, json: 1 }],
  async (call) => {
    body = await call();
  },
);
check(
  "a null stream is no stream",
  body === "1" && noStream.type === "application/json",
);

const limited = (more: ScriptedReply): ScriptedReply[] => [
  { status: 429, headers: { "retry-after": "1" }, json: {}, ...more },
  { json: {} },
];
for (const [what, replies, wait, waited] of [
  ["a delay is not part of the retry-after wait", { delayMs: 700 }, 500, false],
  ["a retry at once did not wait", {}, 0, false],
  [
    "retry-after is read whatever its case",
    { headers: { "Retry-After": "1" } },
    0,
    false,
  ],
  [
    "an empty retry-after asks for nothing",
    { headers: { "retry-after": "" } },
    0,
    undefined,
  ],
] as const) {
  const { requests } = await provided(limited(replies), async (call) => {
    await call();
    await pause(wait);
    await call();
  });
  check(what, requests.length === 2 && requests[1].waitedRetryAfter === waited);
}
const dropped = await provided(limited({ delayMs: 500 }), async (call) => {
  await call(100).catch(() => {});
  await pause(700);
  await call();
});
check(
  "a reply that was never sent asks for no wait",
  dropped.requests.length === 2 &&
    dropped.requests[1].waitedRetryAfter === undefined,
);

const overlapping = await provided(
  [
    { status: 429, headers: { "retry-after": "1" }, json: {} },
    { json: {}, delayMs: 700 },
    { json: {} },
  ],
  async (call) => {
    await call();
    const slow = call();
    await pause(100);
    await Promise.all([slow, call()]);
  },
);
check(
  "a call during a later reply is not held to an earlier wait",
  overlapping.requests.length === 3 &&
    overlapping.requests[2].waitedRetryAfter === undefined,
);

// An interrupted run leaves nothing in the temporary folder.
const interrupted = folder("interrupted");
const own = folder("interrupted-tmp");
copy(interrupted, "http-chat-plain.json");
const hanging = spawn(
  process.execPath,
  [
    ...process.execArgv,
    join(here, "record.ts"),
    "--cases",
    interrupted,
    "--server",
    `${process.execPath} -e setInterval(Object,1000)`,
  ],
  { env: { ...process.env, TMPDIR: own, TEMP: own }, stdio: "ignore" },
);
const sandboxes = () =>
  readdirSync(own).filter((name) => name.startsWith("neurolink-parity-"));
for (let i = 0; i < 600 && !sandboxes().length; i++) {
  await pause(50);
}
const made = sandboxes().length;
await pause(500);
const ended = new Promise((done) => hanging.once("close", done));
hanging.kill("SIGTERM");
await ended;
check(
  "an interrupted run removes its folder",
  made === 1 && sandboxes().length === 0,
);

// Text the model wrote is compared as it is, even when it looks like an id the
// runtime would have made.
const content = folder("content");
copy(content, "sdk-generate-plain.json", (parityCase) => {
  const reply = parityCase.replies[0].json;
  if (reply) {
    reply.choices[0].message.content = "chatcmpl-bbbbbbbbbbbb";
  }
  parityCase.expected.result.content = "chatcmpl-<id-1>";
});
const text = record(content);
check(
  "model text is not normalised",
  verdict(text, "sdk-generate-plain.json", "DIFF", "$.result.content") &&
    text.status === 1,
);

// A stand-in for a foreign server, which answers with what a file tells it to.
// `NOW` becomes the current time. With `launch` it serves from a child process
// of its own.
const stub = join(root, "stub.mjs");
writeFileSync(
  stub,
  `import { spawn } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
const [mode, answerFile, pidFile] = process.argv.slice(2);
if (mode === "launch") {
  const child = spawn(process.execPath, [process.argv[1], "serve", answerFile], {
    stdio: "inherit",
  });
  writeFileSync(pidFile, String(child.pid));
} else {
  const answer = JSON.parse(readFileSync(answerFile, "utf8"));
  const wait = (ms) => new Promise((done) => setTimeout(done, ms ?? 0));
  await wait(answer.boot);
  const call = () =>
    fetch(process.env.PARITY_UPSTREAM_URL + "/v1/chat/completions", {
      method: "POST",
      body: "{}",
    }).catch(() => {});
  if (answer.onStop) {
    process.on("SIGTERM", async () => {
      if (answer.onStop === "ignore") return;
      if (answer.onStop === "call") await call();
      process.exit(answer.onStop === "call" ? 0 : 3);
    });
  }
  const server = createServer(async (request, response) => {
    request.resume();
    await wait(answer.slow);
    response.on("finish", () => {
      if (answer.late) setTimeout(call, answer.late);
      if (answer.chatter) setInterval(call, 100);
      if (answer.exit !== undefined) process.exit(answer.exit);
    });
    const moved = request.url === "/moved";
    if (!moved && request.url !== "/v1/chat/completions") {
      response.writeHead(404).end();
      return;
    }
    response.writeHead(moved ? 200 : (answer.status ?? 200), answer.headers);
    const body = answer.body
      .split('"NOW"')
      .join(String(Math.floor(Date.now() / 1000)));
    const bytes = Buffer.concat([
      Buffer.from(body),
      Buffer.from(answer.tail ?? "", "hex"),
    ]);
    if (answer.hang) {
      response.write(bytes);
    } else {
      response.end(bytes);
    }
  });
  server.listen(0, "127.0.0.1", () => {
    const url =
      "http://127.0.0.1:" + server.address().port + (answer.slash ?? "");
    console.log(
      "PARITY_LISTENING " +
        (answer.upstream ? process.env.PARITY_UPSTREAM_URL : url),
    );
  });
  setTimeout(() => process.exit(9), 60_000);
}
`,
);

const SSE = { "content-type": "text/event-stream" };
const JSON_TYPE = { "content-type": "application/json" };

/** Runs one case against the stand-in and checks the comparison's verdict. */
function probe(
  what: string,
  word: "OK" | "DIFF",
  spec: {
    headers: Record<string, string | string[]>;
    body: string;
    /** Bytes sent after the body, in hex. */
    tail?: string;
    status?: number;
    /** Leave the reply open. */
    hang?: boolean;
    /** Print the fake provider's address as the server's own. */
    upstream?: boolean;
    /** Call the provider this long after the reply. */
    late?: number;
    /** Keep calling the provider after the reply. */
    chatter?: boolean;
    /** Wait this long before listening, and before replying. */
    boot?: number;
    slow?: number;
    /** Exit with this status right after the reply. */
    exit?: number;
    onStop?: "ignore" | "call" | "fail";
    /** Printed after the server's address. */
    slash?: string;
    flags?: string[];
    /** The reason the case must fail to run, when it must. */
    error?: string;
    expected: Record<string, unknown>;
    replies?: unknown[];
    at?: string;
    launch?: string;
  },
): void {
  const dir = folder(`probe-${what.replace(/\W+/g, "-")}`);
  const answer = join(root, `${basename(dir)}.answer`);
  writeFileSync(
    answer,
    JSON.stringify({
      headers: spec.headers,
      body: spec.body,
      tail: spec.tail,
      status: spec.status,
      hang: spec.hang,
      upstream: spec.upstream,
      late: spec.late,
      chatter: spec.chatter,
      boot: spec.boot,
      slow: spec.slow,
      exit: spec.exit,
      onStop: spec.onStop,
      slash: spec.slash,
    }),
  );
  writeFileSync(
    join(dir, "http-stub.json"),
    JSON.stringify({
      entry: "http.chat",
      provider: { id: "deepinfra", model: "fixture-model" },
      input: { body: {} },
      replies: spec.replies ?? [],
      expected: {
        requests: [],
        status: 200,
        headers: { "content-type": spec.headers["content-type"] },
        ...spec.expected,
      },
    }),
  );
  const mode = spec.launch
    ? `launch ${answer} ${spec.launch}`
    : `serve ${answer}`;
  const result = record(dir, [
    "--server",
    `${process.execPath} ${stub} ${mode}`,
    ...(spec.flags ?? []),
  ]);
  const held = spec.error
    ? stopped(result, "http-stub.json", spec.error)
    : verdict(result, "http-stub.json", word, spec.at);
  if (!held) {
    process.stderr.write(result.stderr);
    failures.push(what);
  }
}

const reply = (body: Record<string, unknown>, expected = body) => ({
  headers: JSON_TYPE,
  body: JSON.stringify(body),
  expected: { body: expected },
});

const pidFile = join(root, "server.pid");
probe("CRLF framing gives the same events", "OK", {
  headers: SSE,
  body: 'data: {"content":"hello"}\r\n\r\ndata:{"two":\r\ndata: "lines"}\r\n\r\ndata: [DONE]\r\n\r\n',
  expected: { events: [{ content: "hello" }, { two: "lines" }, "[DONE]"] },
  launch: pidFile,
});
probe("an event with no blank line after it is no event", "DIFF", {
  headers: SSE,
  body: "data: one\n\ndata: two\n",
  expected: { events: ["one", "two"] },
  at: "$.unterminated",
});
probe("a quoted [DONE] is not the bare one", "DIFF", {
  headers: SSE,
  body: 'data: "[DONE]"\n\n',
  expected: { events: ["[DONE]"] },
  at: "$.events.0",
});
const shaped = { repeat: 10, from: 0, item: { content: "w{i} " } };
probe("an event shaped like a collapsed run is not one", "DIFF", {
  headers: SSE,
  body: `data: ${JSON.stringify(shaped)}\n\n`,
  expected: { events: [shaped] },
  at: "$.events.0.literal",
});
probe("an id the runtime made is numbered", "OK", {
  ...reply({ id: "chatcmpl-madeByTheRuntime" }, { id: "chatcmpl-<id-1>" }),
});
probe("a scripted id stays as written", "OK", {
  ...reply({ id: "chatcmpl-abcdefgh1234" }),
  replies: [{ json: { id: "chatcmpl-abcdefgh1234" } }],
});
probe("a creation time from this run is rewritten", "OK", {
  headers: JSON_TYPE,
  body: '{"created":"NOW"}',
  expected: { body: { created: "<created>" } },
});
probe("a creation time from another run is not", "DIFF", {
  ...reply({ created: 1700000000 }, { created: "<created>" as never }),
  at: "$.body.created",
});
probe("a creation time that is not whole is not", "DIFF", {
  headers: JSON_TYPE,
  body: '{"created":"NOW".5}',
  expected: { body: { created: "<created>" } },
  at: "$.body.created",
});
probe("half a character at the end is not lost", "DIFF", {
  headers: SSE,
  body: "data: one\n\n",
  tail: "e298",
  expected: { events: ["one"] },
  at: "$.unterminated",
});
probe("data with the text of a field line is not one", "DIFF", {
  headers: SSE,
  body: 'event: error\n\ndata: {"a":1}\n\n',
  expected: { events: ["event: error", { a: 1 }] },
  at: "$.events.0",
});
probe("an id in a scripted event stream stays", "OK", {
  ...reply({ id: "chatcmpl-abcdefgh1234" }),
  replies: [{ text: 'data: {"id":"chatcmpl-abcdefgh1234"}\n\n' }],
});
probe("runtimeText outside an error is compared", "DIFF", {
  ...reply(
    { parameters: { runtimeText: "number" } },
    { parameters: { runtimeText: "string" } },
  ),
  at: "$.body.parameters.runtimeText",
});
probe("the provider's own error words are compared", "OK", {
  ...reply({ error: { message: "Request terminated" } }),
  replies: [{ json: { error: { message: "Request terminated" } } }],
});
probe("a passed-on header is recorded", "DIFF", {
  headers: { ...JSON_TYPE, "x-ratelimit-reset": "7" },
  body: "{}",
  expected: { body: {} },
  replies: [{ headers: { "x-ratelimit-reset": "7" } }],
  at: "$.headers.x-ratelimit-reset",
});

// Headers: an adapter's own value, a repeated header and ids that are not one.
probe("a rate limit header of the adapter's own is not recorded", "OK", {
  headers: { ...JSON_TYPE, "x-ratelimit-reset": "99" },
  body: "{}",
  expected: { body: {} },
  replies: [{ headers: { "x-ratelimit-reset": "7" } }],
});
probe("every value of a repeated header is kept", "DIFF", {
  headers: { ...JSON_TYPE, "set-cookie": ["a=1", "b=2"] },
  body: "{}",
  expected: {
    headers: { ...JSON_TYPE, "set-cookie": "b=2" },
    body: {},
  },
  at: "$.headers.set-cookie",
});
for (const [what, sent] of [
  ["an empty request id is not one", ""],
  ["a request id that reads as a placeholder is not one", "<present>"],
]) {
  probe(what, "DIFF", {
    headers: { ...JSON_TYPE, "x-request-id": sent },
    body: "{}",
    expected: {
      headers: { ...JSON_TYPE, "x-request-id": "<present>" },
      body: {},
    },
    at: "$.headers.x-request-id",
  });
}

// Ids, times and other text that only looks normalised.
const repeated = [{ sse: [{ repeat: 2, frame: { id: "chatcmpl-r{i}" } }] }];
probe("an id scripted through {i} stays as written", "OK", {
  ...reply({ id: "chatcmpl-r1" }),
  replies: repeated,
});
probe("another id does not pass for one scripted through {i}", "DIFF", {
  ...reply({ id: "chatcmpl-madeByTheRuntime" }, { id: "chatcmpl-r1" }),
  replies: repeated,
  at: "$.body.id",
});
for (const [what, body, at] of [
  ["a written id placeholder", { id: "chatcmpl-<id-1>" }, "$.body.id"],
  ["a written time placeholder", { created: "<created>" }, "$.body.created"],
  ["a written address placeholder", { note: "<upstream>" }, "$.body.note"],
] as const) {
  probe(`${what} is not one`, "DIFF", { ...reply({ ...body }), at });
}
probe("an event shaped like a wrapped one is not one", "DIFF", {
  headers: SSE,
  body: `data: ${JSON.stringify({ literal: shaped })}\n\n`,
  expected: { events: [{ literal: shaped }] },
  at: "$.events.0.literal.literal",
});
probe("a __proto__ key is compared", "DIFF", {
  headers: JSON_TYPE,
  body: '{"__proto__":{}}',
  expected: { body: {} },
  at: "$.body.__proto__",
});

// Bytes and framing.
probe("a byte-order mark is not lost", "DIFF", {
  headers: JSON_TYPE,
  body: "\uFEFF{}",
  expected: { body: {} },
  at: "$.body",
});
probe("a byte that is not UTF-8 is not a replacement character", "DIFF", {
  headers: { "content-type": "text/plain" },
  body: "x",
  tail: "ff",
  expected: { body: "x\uFFFD" },
  at: "$.invalidUtf8",
});
probe("two blocks of field lines are not one", "DIFF", {
  headers: SSE,
  body: "event: a\n\nevent: b\n\n",
  expected: {
    events: [],
    lines: [{ before: 0, lines: ["event: a", "event: b"], alone: true }],
  },
  at: "$.lines.0.lines.1",
});
probe("an unfinished line is not a finished one", "DIFF", {
  headers: SSE,
  body: "data: a\n",
  expected: { events: [], unterminated: "data: a" },
  at: "$.unterminated",
});

// What the caller gets, and from whom.
probe("a redirect is not followed", "DIFF", {
  status: 307,
  headers: { ...JSON_TYPE, location: "/moved" },
  body: "{}",
  expected: {
    headers: { ...JSON_TYPE, location: "/moved" },
    body: {},
  },
  at: "$.status",
});
probe("a reply that never ends is not a cut one", "DIFF", {
  headers: SSE,
  body: "data: one\n\n",
  hang: true,
  flags: ["--deadline", "5000"],
  expected: { events: ["one"], cut: true },
  error: "aborted due to timeout",
});
probe("the fake provider is not the server under test", "DIFF", {
  headers: JSON_TYPE,
  body: "{}",
  upstream: true,
  expected: { body: {} },
  error: "not a server of the runtime's own",
});

// From the reply to the end of the server.
const ok = { headers: JSON_TYPE, body: "{}", expected: { body: {} } };
probe("a provider call after the reply is seen", "DIFF", {
  ...ok,
  late: 100,
  at: "$.requests.0",
});
probe("an address that ends with a slash is used", "OK", {
  ...ok,
  slash: "/",
});
probe("a runtime that never stops calling fails", "DIFF", {
  ...ok,
  chatter: true,
  error: "still calling the provider",
});
probe("one deadline covers the start and the reply", "DIFF", {
  ...ok,
  boot: 5000,
  slow: 5000,
  flags: ["--deadline", "8000"],
  error: "aborted due to timeout",
});
probe("the deadline covers settling", "DIFF", {
  ...ok,
  chatter: true,
  flags: ["--deadline", "5000"],
  error: "aborted due to timeout",
});
probe("a provider call made while stopping is seen", "DIFF", {
  ...ok,
  onStop: "call",
  at: "$.requests.0",
});
for (const [what, spec, error] of [
  ["a server that fails after its reply", { exit: 3 }, "before it was stopped"],
  ["a server that quits after its reply", { exit: 0 }, "before it was stopped"],
  ["a server that fails when stopped", { onStop: "fail" }, "exited with 3"],
  ["a server that will not stop", { onStop: "ignore" }, "did not stop"],
] as const) {
  probe(what, "DIFF", { ...ok, ...spec, error });
}

// Key order and line splitting.
const chunks = Array.from({ length: 12 }, (_, i) =>
  i % 2 ? { b: 1, content: `w${i} ` } : { content: `w${i} `, b: 1 },
);
probe("key order does not decide what collapses", "OK", {
  headers: SSE,
  body: chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join(""),
  expected: {
    events: [{ repeat: 12, from: 0, item: { content: "w{i} ", b: 1 } }],
  },
});
probe("a whole number beyond 2^53 is compared exactly", "DIFF", {
  headers: JSON_TYPE,
  body: '{"n":9007199254740993}',
  expected: { body: { n: 9007199254740992 } },
  at: "$.body",
});

// A stand-in for a foreign runner: it sends the requests a file lists to the
// provider, then prints that file's record.
const runnerStub = join(root, "runner.mjs");
writeFileSync(
  runnerStub,
  `import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { request } from "node:http";
import { connect } from "node:net";
const [answerFile, caseFile, upstream] = process.argv.slice(2);
const answer = JSON.parse(readFileSync(answerFile, "utf8"));
const send = () =>
  Promise.all(
    (answer.requests ?? []).map(
      (spec) =>
        new Promise((resolve) => {
          request(
            upstream + "/v1/chat/completions",
            { method: "POST", headers: spec.headers },
            (response) => response.resume().on("end", resolve),
          ).end(Buffer.from(spec.body, "hex"));
        }),
    ),
  );
if (answer.leftover) {
  // A process that stays in the group, holds no pipe and calls later.
  spawn(
    process.execPath,
    ["-e", "setTimeout(() => fetch(process.argv[1], { method: 'POST', body: '{}' }), 200)", upstream + "/v1/chat/completions"],
    { stdio: "ignore" },
  ).unref();
}
if (answer.tunnel) {
  await new Promise((resolve) => {
    request(upstream, { method: "CONNECT", path: "example.invalid:443" })
      .on("connect", resolve)
      .on("error", resolve)
      .on("close", resolve)
      .end();
  });
}
if (answer.garbled) {
  await new Promise((resolve) => {
    const socket = connect(Number(new URL(upstream).port), "127.0.0.1", () =>
      socket.end("not a request\\r\\n\\r\\n"),
    );
    socket.on("close", resolve).on("error", resolve).resume();
  });
}
if (answer.unfinished) {
  const open = request(upstream + "/v1/chat/completions", {
    method: "POST",
    headers: { "content-length": "10" },
  });
  open.on("error", () => {});
  await new Promise((resolve) => open.write("{}", () => setTimeout(resolve, 100)));
}
if (!answer.late) await send();
const record = answer.showCase
  ? { result: { shown: Object.keys(JSON.parse(readFileSync(caseFile, "utf8"))) } }
  : answer.record;
for (let i = 0; i < (answer.times ?? 1); i++) {
  console.log("PARITY_RECORD " + (answer.raw ?? JSON.stringify(record)));
}
if (answer.late) setTimeout(send, 200);
if (answer.unfinished) setTimeout(() => process.exit(0), 100);
if (answer.stay) setTimeout(() => {}, 60_000);
process.exitCode = answer.exit ?? 0;
`,
);

const hex = (text: string) => Buffer.from(text).toString("hex");
const sent = (body: string, headers: Record<string, string | string[]>) => ({
  body,
  headers,
});
const seen = (body: unknown, headers: Record<string, string>) => ({
  method: "POST",
  path: "/v1/chat/completions",
  headers,
  body,
});

/** Runs one SDK case against the stand-in runner. */
function runnerProbe(
  what: string,
  outcome: "OK" | "DIFF" | { error: string },
  answer: Record<string, unknown>,
  expected: Record<string, unknown>,
  at?: string,
  flags: string[] = [],
): void {
  const dir = folder(`runner-${what.replace(/\W+/g, "-")}`);
  const file = join(root, `${basename(dir)}.answer`);
  writeFileSync(file, JSON.stringify(answer));
  writeFileSync(
    join(dir, "sdk-stub.json"),
    JSON.stringify({
      entry: "sdk.generate",
      provider: { id: "deepinfra", model: "fixture-model" },
      input: {},
      replies: [{ json: {} }],
      expected,
    }),
  );
  const result = record(dir, [
    "--runner",
    `${process.execPath} ${runnerStub} ${file}`,
    ...flags,
  ]);
  const held =
    typeof outcome === "string"
      ? verdict(result, "sdk-stub.json", outcome, at)
      : stopped(result, "sdk-stub.json", outcome.error);
  if (!held) {
    process.stderr.write(result.stderr);
    failures.push(what);
  }
}

const key = { authorization: "Bearer sk-test-not-real" };
const masked = { authorization: "Bearer <api-key>" };
runnerProbe(
  "the requests the provider got are recorded",
  "OK",
  { requests: [sent(hex("{}"), key)], record: {} },
  { requests: [seen({}, masked)] },
);
runnerProbe(
  "a runner may not report the requests itself",
  { error: "a field the harness owns: requests" },
  { record: { requests: [seen({}, masked)] } },
  { requests: [seen({}, masked)] },
);
runnerProbe(
  "a runner that prints two records fails",
  { error: "more than one PARITY_RECORD line" },
  { record: {}, times: 2 },
  { requests: [] },
);
runnerProbe(
  "a runner that fails after its record fails",
  { error: "the exit status was 3" },
  { record: {}, exit: 3 },
  { requests: [] },
);
runnerProbe(
  "a request sent after the record counts",
  "OK",
  { requests: [sent(hex("{}"), key)], record: {}, late: true },
  { requests: [seen({}, masked)] },
);
runnerProbe(
  "a runner is not shown the expected record",
  "OK",
  { showCase: true },
  { requests: [], result: { shown: ["entry", "provider", "input"] } },
);
runnerProbe(
  "a repeated request header is kept",
  "DIFF",
  {
    requests: [
      sent(hex("{}"), {
        authorization: [key.authorization, "Bearer another"],
      }),
    ],
    record: {},
  },
  { requests: [seen({}, masked)] },
  "$.requests.0.headers.authorization",
);
runnerProbe(
  "a key placeholder sent as the key is not the key",
  "DIFF",
  { requests: [sent(hex("{}"), masked)], record: {} },
  { requests: [seen({}, masked)] },
  "$.requests.0.headers.authorization",
);
runnerProbe(
  "a JSON string body is not the bare text",
  "DIFF",
  { requests: [sent(hex('"x"'), key)], record: {} },
  { requests: [seen("x", masked)] },
  "$.requests.0.body",
);
runnerProbe(
  "a request byte that is not UTF-8 is noticed",
  "DIFF",
  { requests: [sent("78ff", key)], record: {} },
  { requests: [seen("x\uFFFD", masked)] },
  "$.requests.0.invalidUtf8",
);

runnerProbe(
  "U+2028 in a record is data",
  "OK",
  { record: { result: { content: "a\u2028b\u2029c" } } },
  { requests: [], result: { content: "a\u2028b\u2029c" } },
);
runnerProbe(
  "a runner's number beyond 2^53 is not rounded",
  { error: "a number JSON cannot keep" },
  { raw: '{"result":{"n":9007199254740993}}' },
  { requests: [], result: { n: 9007199254740992 } },
);
for (const [what, answer] of [
  ["a call from a process left behind is seen", { leftover: true }],
  ["a tunnel request is seen", { tunnel: true }],
  ["bytes that are no request are seen", { garbled: true }],
  ["a request left unfinished is seen", { unfinished: true }],
] as const) {
  runnerProbe(
    what,
    "DIFF",
    { ...answer, record: {} },
    { requests: [] },
    "$.requests.0",
  );
}

// A runtime's wording is taken for a category only when it is nothing else.
const cutOnly = { requests: [], error: { category: "network-cut" } };
for (const [what, error] of [
  [
    "another failure that ends in a matching word is not a cut",
    { class: "AuthError", message: "401 invalid API key, session terminated" },
  ],
  [
    "an error of another class is not a cut",
    { class: "AuthError", message: "terminated" },
  ],
  [
    "a runtime may not hide text under runtimeText",
    { category: "network-cut", runtimeText: { message: "401 invalid key" } },
  ],
] as const) {
  runnerProbe(what, "DIFF", { record: { error } }, cutOnly);
}
const ours = "Provider deepinfra failed: [deepinfra] Connection error: ";
const sorted = {
  requests: [],
  error: {
    category: "network-cut",
    class: "Error",
    name: "Error",
    message: ours,
  },
};
const thrown = { class: "Error", name: "Error" };
runnerProbe(
  "NeuroLink's prefix and class are compared, the wording is not",
  "OK",
  { record: { error: { ...thrown, message: `${ours}terminated` } } },
  sorted,
);
runnerProbe(
  "another prefix is a difference",
  "DIFF",
  {
    record: { error: { ...thrown, message: "Provider x failed: terminated" } },
  },
  sorted,
  "$.error.message",
);
runnerProbe(
  "a runtime may report the category and give no wording",
  "OK",
  { record: { error: { category: "network-cut", ...thrown, message: ours } } },
  sorted,
);

runnerProbe(
  "the deadline covers the end of a runner",
  { error: "aborted due to timeout" },
  { record: {}, stay: true },
  { requests: [] },
  undefined,
  ["--deadline", "5000"],
);

// The TypeScript runner must not write a number JSON lacks as null.
const infinite = folder("infinite");
copy(infinite, "sdk-generate-plain.json", (parityCase) => {
  const [first] = parityCase.replies as Array<{
    json?: unknown;
    text?: string;
  }>;
  first.text = JSON.stringify(first.json).replace(
    '"completion_tokens":7',
    '"completion_tokens":1e400',
  );
  delete first.json;
  Object.assign(parityCase.expected.result, {
    usage: { input: 11, output: null, total: 18 },
  });
});
check(
  "an infinite number is not null",
  verdict(
    record(infinite),
    "sdk-generate-plain.json",
    "DIFF",
    "$.result.usage.output",
  ),
);

// Change one leaf of what a runtime gave, and the comparison must see it.
// Only these may change from run to run.
const NORMALISED = [
  "an id the runtime made (reply, chunk or tool call), if every use of it changes alike",
  "`created` within the time of the run",
  "`x-request-id`, if not empty",
  "another runtime only: the text and class of an error under `runtimeText`",
];
const ID_PATH =
  /^((body|events\.\*)(\.choices\.\*\.(message|delta)\.tool_calls\.\*)?\.id|requests\.\*\.body\.messages\.\*\.(tool_call_id|tool_calls\.\*\.id)|(result\.(toolCalls|toolResults|toolExecutions|events)|toolEvents)\.\*\.toolCallId)$/;
const RUN = {
  upstream: "http://127.0.0.1:1",
  apiKey: "sk-test-not-real",
  startedAt: Date.now(),
};
const now = Math.floor(RUN.startedAt / 1000);
type Node = Record<string, unknown>;

/** The error a runtime threw, before the harness sorted its wording. */
function uncategorised(value: Node): Node {
  const { category, runtimeText, ...rest } = value;
  if (!category || !runtimeText) {
    return value;
  }
  const wording = runtimeText as Node;
  return {
    ...rest,
    ...wording,
    ...(typeof rest.message === "string" && "message" in wording
      ? { message: `${rest.message}${wording.message}` }
      : {}),
  };
}

/** What a runtime would have had to give for this record to come out of it. */
function given(value: unknown, path: string): unknown {
  if (typeof value === "string") {
    if (value === "<created>") {
      return now;
    }
    return value
      .replace("<api-key>", RUN.apiKey)
      .replace("<upstream-host>", "127.0.0.1:1")
      .replace("<upstream>", RUN.upstream)
      .replace(/^(chatcmpl-|call_)<id-(\d+)>$/, "$1runtime$2")
      .replace("<present>", "req-1");
  }
  if (Array.isArray(value)) {
    const items =
      path === "events"
        ? value.flatMap((item) => {
            const run = item as {
              repeat?: number;
              from: number;
              item: unknown;
            };
            const template = JSON.stringify(run?.item);
            return typeof run?.repeat !== "number"
              ? [item]
              : Array.from({ length: run.repeat }, (_, i) =>
                  JSON.parse(template.split("w{i} ").join(`w${run.from + i} `)),
                );
          })
        : value;
    return items.map((item) => given(item, `${path}.*`));
  }
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(uncategorised(value as Node)).map(([name, item]) => [
        name,
        given(item, path ? `${path}.${name}` : name),
      ]),
    );
  }
  return value;
}

/** Every value that is not a filled object or list, with the way to it. */
function leaves(value: unknown, way: string[] = []): string[][] {
  if (value && typeof value === "object" && Object.keys(value).length) {
    return Object.entries(value).flatMap(([name, item]) =>
      leaves(item, [...way, name]),
    );
  }
  return [way];
}

const at = (record: unknown, way: string[]): Node =>
  way.reduce((node, name) => node[name] as Node, record as Node);

function changed(value: unknown): unknown {
  if (typeof value === "string") {
    return `${value}x`;
  }
  if (typeof value === "number") {
    return value + 1;
  }
  if (typeof value === "boolean") {
    return !value;
  }
  return value === null ? 0 : [value];
}

const reached = new Set<number>();
/** Which entry of `NORMALISED` covers this leaf, or -1. */
function normalised(way: string[], value: unknown): number {
  const path = way.map((n) => (/^\d+$/.test(n) ? "*" : n)).join(".");
  if (ID_PATH.test(path) && /^(chatcmpl-|call_)runtime\d+$/.test(`${value}`)) {
    return 0;
  }
  if (/^(body|events\.\*)\.created$/.test(path) && value === now) {
    return 1;
  }
  return path === "headers.x-request-id" ? 2 : -1;
}

function mutate(
  name: string,
  parityCase: { replies: []; input: unknown; expected: unknown },
): void {
  const run = { ...RUN, scripted: scriptedBy(parityCase) };
  const raw = given(parityCase.expected, "");
  const want = comparable(parityCase.expected, true);
  const found = (record: unknown) =>
    differences(want, comparable(normalize(record, run), true)).length;
  if (found(raw)) {
    failures.push(`${name}: the unchanged result differs`);
    return;
  }
  const all = leaves(raw);
  // At most about 150 of them, evenly spread.
  const step = Math.ceil(all.length / 150);
  for (const [index, way] of all.entries()) {
    if (index % step) {
      continue;
    }
    const copyOf = structuredClone(raw);
    const last = way[way.length - 1];
    const parent = at(copyOf, way.slice(0, -1));
    const value = parent[last];
    const rule = normalised(way, value);
    parent[last] = changed(value);
    if (rule === 0) {
      const uses = all.filter(
        (other) =>
          at(raw, other.slice(0, -1))[other[other.length - 1]] === value,
      );
      if (uses.length > 1 && !found(copyOf)) {
        failures.push(`${name}: one use of an id changed unseen`);
      }
      for (const other of uses) {
        at(copyOf, other.slice(0, -1))[other[other.length - 1]] = parent[last];
      }
    }
    reached.add(rule);
    if (Boolean(found(copyOf)) === rule >= 0) {
      failures.push(`${name}: ${way.join(".")}`);
    }
  }
  // A key more, in any object.
  const objects = new Set(all.map((way) => way.slice(0, -1).join("\n")));
  for (const joined of [...objects].slice(0, 40)) {
    const way = joined ? joined.split("\n") : [];
    for (const extra of ["added", "__proto__"]) {
      const copyOf = structuredClone(raw);
      const node = at(copyOf, way);
      if (!Array.isArray(node)) {
        Object.defineProperty(node, extra, { value: {}, enumerable: true });
        if (!found(copyOf)) {
          failures.push(`${name}: ${extra} added at ${way.join(".")}`);
        }
      }
    }
  }
}

const mutationStart = Date.now();
const caseDir = join(here, "cases");
for (const name of readdirSync(caseDir).filter((n) => n.endsWith(".json"))) {
  mutate(name, JSON.parse(readFileSync(join(caseDir, name), "utf8")));
}
// The places no committed case has yet.
mutate("a made-up record", {
  replies: [],
  input: {},
  expected: {
    headers: { "x-request-id": "<present>" },
    body: {
      created: "<created>",
      error: {
        category: "network-cut",
        status: 502,
        class: "Error",
        message: "Provider deepinfra failed: ",
        runtimeText: { message: "terminated" },
      },
    },
  },
});
// Another runtime may word a dropped connection its own way.
const cut = { replies: [], input: {} };
const words = (message: string) =>
  comparable(
    normalize({ error: { message } }, { ...RUN, scripted: scriptedBy(cut) }),
    true,
  );
if (!differences(words("terminated"), words("other side closed")).length) {
  reached.add(3);
}

check(
  "the mutation probe takes under a minute",
  Date.now() - mutationStart < 60_000,
);
console.log(`mutation probe: ${Date.now() - mutationStart} ms`);
check(
  "every normalised leaf was tried",
  NORMALISED.every((_, rule) => reached.has(rule)),
);
console.log(`Normalised on purpose:\n  ${NORMALISED.join("\n  ")}`);

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}
const serverPid = existsSync(pidFile)
  ? Number(readFileSync(pidFile, "utf8"))
  : 0;
for (let i = 0; i < 40 && serverPid > 1 && alive(serverPid); i++) {
  await new Promise((resolve) => setTimeout(resolve, 50));
}
check(
  "the launcher's child process is stopped",
  serverPid > 1 && !alive(serverPid),
);
if (serverPid > 1 && alive(serverPid)) {
  process.kill(serverPid, "SIGKILL");
}

// Removes the one directory this script made, and nothing else.
const real = realpathSync(root);
if (
  dirname(real) === realpathSync(tmpdir()) &&
  basename(real).startsWith("neurolink-parity-selftest-")
) {
  rmSync(real, { recursive: true, force: true });
}

for (const what of failures) {
  console.log(`self-test FAILED: ${what}`);
}
if (!failures.length) {
  console.log("self-test passed");
}
process.exit(failures.length ? 1 : 0);
