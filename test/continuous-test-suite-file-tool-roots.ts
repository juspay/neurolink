/**
 * The built-in file tools and bash's `cwd` argument must stay inside their
 * configured roots, with symlinks resolved on both sides. A request's
 * attached files are its own, and stay with its user and session.
 *
 * End-to-end through the public `generate()` and the built CLI against a local,
 * stateless endpoint that replays the tool calls named in the prompt. Every
 * assertion reads the tool result the endpoint received back, so nothing here
 * depends on model behaviour. The endpoint is stateless on purpose: concurrent
 * `generate()` calls with different roots can interleave freely and each still
 * gets exactly the tool calls it asked for.
 *
 * Run: pnpm run test:file-tool-roots
 */

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import { Skip, defineSuite, runCLI } from "./helpers/harness.js";
import { assertDistFresh } from "./helpers/distFreshness.js";

process.env.NEUROLINK_ENABLE_BASH_TOOL = "true";
process.env.NEUROLINK_SKIP_MCP = "true";
process.env.OPENAI_COMPATIBLE_API_KEY = "test-key";

assertDistFresh();
const {
  createAuthMiddleware,
  createSessionMiddleware,
  createServer: createApi,
  NeuroLink,
  registerAllRoutes,
} = await import("../dist/index.js");

const { test, runSuite } = defineSuite("File tool roots", { offline: true });

type PlannedCall = { name: string; args: Record<string, unknown> };
type ToolOutcome = { success: boolean; text: string };

const PLAN_OPEN = "PLAN<<";
const PLAN_CLOSE = ">>PLAN";

let nonceCounter = 0;

const planPrompt = (nonce: string, calls: PlannedCall[]) =>
  `Run these tools. ${PLAN_OPEN}${JSON.stringify({ nonce, calls })}${PLAN_CLOSE}`;

const completion = (
  message: Record<string, unknown>,
  finishReason: string,
) => ({
  id: "replay",
  object: "chat.completion",
  created: 1,
  model: "test-model",
  choices: [
    {
      index: 0,
      message: { role: "assistant", ...message },
      finish_reason: finishReason,
    },
  ],
  usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
});

const textOf = (content: unknown): string =>
  typeof content === "string"
    ? content
    : Array.isArray(content)
      ? content.map((part) => (part as { text?: string }).text ?? "").join("")
      : "";

async function startReplayServer() {
  const bodies: Array<Record<string, unknown>> = [];
  const server = createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => (raw += chunk));
    req.on("end", () => {
      if (req.method !== "POST" || !raw) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            object: "list",
            data: [{ id: "test-model", object: "model" }],
          }),
        );
        return;
      }
      const body = JSON.parse(raw) as Record<string, unknown>;
      bodies.push(body);
      // stream() asks for server-sent events; everything else gets one JSON body.
      const reply = (
        message: Record<string, unknown>,
        finishReason: string,
      ) => {
        if (body.stream !== true) {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify(completion(message, finishReason)));
          return;
        }
        const chunk = (delta: Record<string, unknown>, finish: string | null) =>
          `data: ${JSON.stringify({
            id: "replay",
            object: "chat.completion.chunk",
            created: 1,
            model: "test-model",
            choices: [{ index: 0, delta, finish_reason: finish }],
          })}\n\n`;
        const toolCalls = (message.tool_calls ?? []) as Array<
          Record<string, unknown>
        >;
        const delta = toolCalls.length
          ? {
              role: "assistant",
              tool_calls: toolCalls.map((call, index) => ({ index, ...call })),
            }
          : { role: "assistant", content: String(message.content ?? "") };
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        res.write(chunk(delta, null));
        res.write(chunk({}, finishReason));
        res.end("data: [DONE]\n\n");
      };
      const messages = (body.messages ?? []) as Array<{
        role: string;
        content: unknown;
      }>;
      if (messages.some((message) => message.role === "tool")) {
        reply({ content: "done" }, "stop");
        return;
      }
      const userText = messages
        .filter((message) => message.role === "user")
        .map((message) => textOf(message.content))
        .join("\n");
      const start = userText.indexOf(PLAN_OPEN);
      const end = userText.indexOf(PLAN_CLOSE);
      if (start === -1 || end === -1) {
        reply({ content: "no plan" }, "stop");
        return;
      }
      const plan = JSON.parse(
        userText.slice(start + PLAN_OPEN.length, end),
      ) as {
        nonce: string;
        calls: PlannedCall[];
      };
      const toolCalls = plan.calls.map((call, index) => ({
        id: `${plan.nonce}_${index}`,
        type: "function",
        function: { name: call.name, arguments: JSON.stringify(call.args) },
      }));
      reply({ content: null, tool_calls: toolCalls }, "tool_calls");
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  return {
    baseURL: `http://127.0.0.1:${port}`,
    requestCount: () => bodies.length,
    /** The user's text in the first request that carried the plan `nonce`. */
    prompt: (nonce: string): string =>
      bodies
        .map((body) =>
          ((body.messages ?? []) as Array<{ role: string; content: unknown }>)
            .filter((message) => message.role === "user")
            .map((message) => textOf(message.content))
            .join("\n"),
        )
        .find((text) => text.includes(`"nonce":"${nonce}"`)) ?? "",
    outcomes: (nonce: string): ToolOutcome[] => {
      const found: Array<[number, ToolOutcome]> = [];
      for (const body of bodies) {
        for (const message of (body.messages ?? []) as Array<
          Record<string, unknown>
        >) {
          const id = String(message.tool_call_id ?? "");
          if (message.role !== "tool" || !id.startsWith(`${nonce}_`)) {
            continue;
          }
          const index = Number(id.slice(nonce.length + 1));
          if (found.some(([seen]) => seen === index)) {
            continue;
          }
          const text = textOf(message.content);
          found.push([
            index,
            { success: /"success"\s*:\s*true/.test(text), text },
          ]);
        }
      }
      return found.sort(([a], [b]) => a - b).map(([, outcome]) => outcome);
    },
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

const server = await startReplayServer();
process.env.OPENAI_COMPATIBLE_BASE_URL = server.baseURL;

// Fixture tree, resolved through realpath so macOS /var → /private/var does
// not make a correctly-contained path look like an escape.
//
// Built under /tmp on macOS rather than os.tmpdir(): analyzeCSV refuses system
// directories even inside a permitted root, its list includes /private/var, and
// os.tmpdir() there (/var/folders/...) resolves into it. Left there, the tool
// refuses every fixture file at its schema, so the parse and FIFO checks these
// cases are about never run, and a refused escape may be the denylist's doing.
const FIXTURE_BASE = process.platform === "darwin" ? "/tmp" : os.tmpdir();
const P = fs.realpathSync(fs.mkdtempSync(path.join(FIXTURE_BASE, "nl-roots-")));
const A = path.join(P, "A");
const B = path.join(P, "B");
const EVIL = path.join(P, "A-evil");
const ALIAS = path.join(P, "alias");
fs.mkdirSync(A);
fs.mkdirSync(B);
fs.mkdirSync(EVIL);
fs.writeFileSync(path.join(A, "a.txt"), "alpha");
fs.writeFileSync(path.join(B, "b.txt"), "bravo");
fs.writeFileSync(path.join(EVIL, "evil.txt"), "evil");
fs.symlinkSync(B, path.join(A, "escape"));
fs.symlinkSync(B, path.join(A, "linkdir"));
fs.symlinkSync(B, ALIAS);
fs.writeFileSync(path.join(B, "secret.txt"), "TOP-SECRET-OUTSIDE");
// A file link out of the root, a file link and a directory link that stay
// inside it, and a CSV on each side of the boundary.
fs.symlinkSync(path.join(B, "secret.txt"), path.join(A, "linkfile"));
fs.symlinkSync(path.join(A, "a.txt"), path.join(A, "inner"));
fs.mkdirSync(path.join(A, "sub"));
fs.writeFileSync(path.join(A, "sub", "s.txt"), "sierra");
fs.symlinkSync(path.join(A, "sub"), path.join(A, "innerdir"));
fs.writeFileSync(
  path.join(A, "inside.csv"),
  "zebra_count,quokka_total\n1,2\n3,4\n",
);
fs.writeFileSync(
  path.join(B, "outside.csv"),
  "wombat_count,numbat_total\n5,6\n",
);

type SdkOptions = Record<string, unknown>;
type Sdk = {
  generate: (options: SdkOptions) => Promise<unknown>;
  generateText: (options: SdkOptions) => Promise<unknown>;
  stream: (options: SdkOptions) => Promise<{ stream: AsyncIterable<unknown> }>;
  executeTool: (
    name: string,
    params: unknown,
    options?: Record<string, unknown>,
  ) => Promise<unknown>;
  registerTool: (name: string, tool: Record<string, unknown>) => void;
  setToolContext: (context: Record<string, unknown>) => void;
  getToolRegistry: () => {
    executeTool: (name: string, params: unknown) => Promise<unknown>;
  };
  createWorkerInstance: (options?: Record<string, unknown>) => Sdk;
};

const newSdk = (config?: Record<string, unknown>): Sdk =>
  new NeuroLink(config) as unknown as Sdk;

async function runTools(
  calls: PlannedCall[],
  options: { sdk?: Sdk; toolRoots?: string[] } = {},
): Promise<ToolOutcome[]> {
  const nonce = `n${++nonceCounter}`;
  const sdk = options.sdk ?? newSdk();
  await sdk.generate({
    input: { text: planPrompt(nonce, calls) },
    provider: "openai-compatible",
    model: "test-model",
    maxSteps: 3,
    disableInternalFallback: true,
    ...(options.toolRoots !== undefined
      ? { toolRoots: options.toolRoots }
      : {}),
  });
  const outcomes = server.outcomes(nonce);
  assert.equal(
    outcomes.length,
    calls.length,
    "not every planned tool call reached a result",
  );
  return outcomes;
}

async function inDirectory<T>(dir: string, run: () => Promise<T>): Promise<T> {
  const previous = process.cwd();
  process.chdir(dir);
  try {
    return await run();
  } finally {
    process.chdir(previous);
  }
}

const read = (filePath: string): PlannedCall => ({
  name: "readFile",
  args: { path: filePath },
});
const bash = (command: string, cwd?: string): PlannedCall => ({
  name: "executeBashCommand",
  args: cwd === undefined ? { command } : { command, cwd },
});

await test("default roots: a file inside the working directory is readable", async () => {
  const [outcome] = await inDirectory(A, () => runTools([read("a.txt")]));
  assert.ok(
    outcome.success,
    "reading a file inside the working directory was refused",
  );
  assert.ok(
    outcome.text.includes("alpha"),
    "the file content did not come back",
  );
});

await test("default roots: an absolute path outside the working directory is denied", async () => {
  const [outcome] = await inDirectory(A, () =>
    runTools([read(path.join(B, "b.txt"))]),
  );
  assert.ok(!outcome.success, "an absolute path outside the root was read");
});

await test("a symlink inside the root that points outside it is denied", async () => {
  const [outcome] = await inDirectory(A, () =>
    runTools([read("escape/b.txt")]),
  );
  assert.ok(!outcome.success, "a symlink escape out of the root was followed");
  assert.ok(
    !outcome.text.includes("bravo"),
    "content from outside the root leaked through a symlink",
  );
});

await test("`..` traversal out of the root is denied", async () => {
  const [outcome] = await inDirectory(A, () => runTools([read("../B/b.txt")]));
  assert.ok(!outcome.success, "a `..` traversal out of the root was read");
});

await test("a sibling directory sharing the root's prefix is denied (file tools and bash cwd)", async () => {
  const [file, shell] = await inDirectory(A, () =>
    runTools([read(path.join(EVIL, "evil.txt")), bash("pwd", EVIL)]),
  );
  assert.ok(!file.success, "readFile accepted a sibling-prefix directory");
  assert.ok(!shell.success, "bash accepted a sibling-prefix cwd");
});

await test("writing through a symlinked parent directory is denied", async () => {
  const target = path.join(B, "via-link.txt");
  const [outcome] = await inDirectory(A, () =>
    runTools([
      {
        name: "writeFile",
        args: { path: "linkdir/via-link.txt", content: "x", mode: "create" },
      },
    ]),
  );
  assert.ok(
    !outcome.success,
    "a write through a symlinked parent was accepted",
  );
  assert.ok(!fs.existsSync(target), "a file was created outside the root");
});

await test("instance roots allow a directory outside the working directory", async () => {
  const sdk = newSdk({ tools: { fileRoots: [B] } });
  const [inside, formerCwd] = await inDirectory(A, () =>
    runTools([read(path.join(B, "b.txt")), read(path.join(A, "a.txt"))], {
      sdk,
    }),
  );
  assert.ok(inside.success, "a file inside the configured root was refused");
  assert.ok(
    !formerCwd.success,
    "configured roots did not replace the working-directory default",
  );
});

await test("roots given through a symlink are resolved, so their own files stay usable", async () => {
  const sdk = newSdk({ tools: { fileRoots: [ALIAS] } });
  const [readBack, written] = await inDirectory(A, () =>
    runTools(
      [
        read(path.join(ALIAS, "b.txt")),
        {
          name: "writeFile",
          args: {
            path: path.join(ALIAS, "alias-new.txt"),
            content: "y",
            mode: "create",
          },
        },
      ],
      { sdk },
    ),
  );
  assert.ok(readBack.success, "a read through a symlinked root was refused");
  assert.ok(written.success, "a write through a symlinked root was refused");
  assert.ok(
    fs.existsSync(path.join(B, "alias-new.txt")),
    "the write did not land in the root",
  );
});

await test("per-call roots narrow the instance ceiling", async () => {
  const sdk = newSdk({ tools: { fileRoots: [P] } });
  const [inside, outside] = await runTools(
    [read(path.join(A, "a.txt")), read(path.join(B, "b.txt"))],
    { sdk, toolRoots: [A] },
  );
  assert.ok(inside.success, "a file inside the per-call root was refused");
  assert.ok(
    !outside.success,
    "a per-call root did not narrow the instance ceiling",
  );
});

await test("per-call roots cannot widen the instance ceiling", async () => {
  const sdk = newSdk({ tools: { fileRoots: [A] } });
  const before = server.requestCount();
  await assert.rejects(
    () =>
      sdk.generate({
        input: { text: "unused" },
        provider: "openai-compatible",
        model: "test-model",
        disableInternalFallback: true,
        toolRoots: [B],
      }),
    /outside the permitted roots/,
    "a per-call root outside the instance ceiling was not rejected as widening",
  );
  assert.equal(
    server.requestCount(),
    before,
    "the model was called before the widening root was rejected",
  );
});

await test("concurrent calls with different roots do not leak into each other", async () => {
  const sdk = newSdk({ tools: { fileRoots: [P] } });
  const both = [read(path.join(A, "a.txt")), read(path.join(B, "b.txt"))];
  const [first, second] = await Promise.all([
    runTools(both, { sdk, toolRoots: [A] }),
    runTools(both, { sdk, toolRoots: [B] }),
  ]);
  assert.ok(
    first[0].success && !first[1].success,
    "the [A] call saw the wrong roots",
  );
  assert.ok(
    !second[0].success && second[1].success,
    "the [B] call saw the wrong roots",
  );
});

await test("an empty root list denies every file tool", async () => {
  const [file, listing] = await inDirectory(A, () =>
    runTools([read("a.txt"), { name: "listDirectory", args: { path: "." } }], {
      toolRoots: [],
    }),
  );
  assert.ok(!file.success, "readFile ran with no roots");
  assert.ok(!listing.success, "listDirectory ran with no roots");
});

await test("a missing root rejects before any model call", async () => {
  const before = server.requestCount();
  await assert.rejects(
    () =>
      newSdk({ tools: { fileRoots: [path.join(P, "missing")] } }).generate({
        input: { text: "unused" },
        provider: "openai-compatible",
        model: "test-model",
        disableInternalFallback: true,
      }),
    /does not exist/,
    "a missing root was not rejected as missing",
  );
  assert.equal(
    server.requestCount(),
    before,
    "the model was called before the missing root was rejected",
  );
});

await test("bash: the cwd argument must be inside a root", async () => {
  const sdk = newSdk({ tools: { fileRoots: [A] } });
  const [outcome] = await runTools([bash("pwd", B)], { sdk });
  assert.ok(!outcome.success, "bash ran with a cwd outside the roots");
});

await test("bash: `cd` inside a command still escapes the roots (documented limitation)", async () => {
  const sdk = newSdk({ tools: { fileRoots: [A] } });
  const [outcome] = await runTools(
    [bash(`cd ${JSON.stringify(B)} && cat b.txt`)],
    { sdk },
  );
  assert.ok(
    outcome.success,
    "the pinned limitation changed: bash no longer reaches outside the roots",
  );
  assert.ok(
    outcome.text.includes("bravo"),
    "bash did not read the file outside the roots",
  );
});

await test("CLI: --tool-root passes roots to the file tools", async () => {
  const nonce = `n${++nonceCounter}`;
  const result = await runCLI(
    [
      "generate",
      planPrompt(nonce, [read(path.join(B, "b.txt"))]),
      "--provider",
      "openai-compatible",
      "--model",
      "test-model",
      "--tool-root",
      B,
      "--format",
      "json",
    ],
    { env: { OPENAI_COMPATIBLE_BASE_URL: server.baseURL }, timeoutMs: 60_000 },
  );
  assert.equal(result.exitCode, 0, "the CLI run failed");
  const [outcome] = server.outcomes(nonce);
  assert.ok(outcome?.success, "--tool-root did not admit a file inside it");
});

await test("CLI: --tool-root with a missing directory exits non-zero", async () => {
  const result = await runCLI(
    [
      "generate",
      "unused",
      "--provider",
      "openai-compatible",
      "--model",
      "test-model",
      "--tool-root",
      path.join(P, "missing"),
    ],
    { env: { OPENAI_COMPATIBLE_BASE_URL: server.baseURL }, timeoutMs: 60_000 },
  );
  assert.notEqual(result.exitCode, 0, "a missing --tool-root was accepted");
  assert.ok(
    /does not exist/.test(result.stderr + result.stdout),
    "the CLI failed for a reason other than the missing root",
  );
});

const SECRET = path.join(B, "secret.txt");
const leaked = (text: string) => text.includes("TOP-SECRET-OUTSIDE");

async function planned(
  api: "generate" | "generateText" | "stream",
  sdk: Sdk,
  calls: PlannedCall[],
  extra: Record<string, unknown> = {},
): Promise<ToolOutcome[]> {
  const nonce = `n${++nonceCounter}`;
  const common = {
    provider: "openai-compatible",
    model: "test-model",
    maxSteps: 3,
    disableInternalFallback: true,
    ...extra,
  };
  const prompt = planPrompt(nonce, calls);
  if (api === "generateText") {
    await sdk.generateText({ prompt, ...common });
  } else if (api === "stream") {
    const result = await sdk.stream({ input: { text: prompt }, ...common });
    for await (const _event of result.stream) {
      // Drain so the tool loop runs to completion.
    }
  } else {
    await sdk.generate({ input: { text: prompt }, ...common });
  }
  const outcomes = server.outcomes(nonce);
  assert.equal(
    outcomes.length,
    calls.length,
    "not every planned tool call reached a result",
  );
  return outcomes;
}

const toText = (value: unknown): string => {
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
};

async function directCall(run: () => Promise<unknown>): Promise<string> {
  try {
    return toText(await run());
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

await test("a dangling symlink inside the root cannot be written through to a file outside it", async () => {
  const planted = path.join(B, "planted.txt");
  fs.symlinkSync(planted, path.join(A, "dangling"));
  try {
    const sdk = newSdk({ tools: { fileRoots: [A] } });
    const [created, overwritten] = await runTools(
      [
        {
          name: "writeFile",
          args: {
            path: path.join(A, "dangling"),
            content: "PWNED",
            mode: "create",
          },
        },
        {
          name: "writeFile",
          args: {
            path: path.join(A, "dangling"),
            content: "PWNED",
            mode: "overwrite",
          },
        },
      ],
      { sdk },
    );
    assert.ok(
      !created.success,
      "a create through a dangling symlink was accepted",
    );
    assert.ok(
      !overwritten.success,
      "an overwrite through a dangling symlink was accepted",
    );
    assert.ok(
      !fs.existsSync(planted),
      "a file was created outside the root through a dangling symlink",
    );
  } finally {
    fs.rmSync(path.join(A, "dangling"), { force: true });
    fs.rmSync(planted, { force: true });
  }
});

await test("a dangling symlink inside the root is refused for reads", async () => {
  fs.symlinkSync(path.join(B, "later.txt"), path.join(A, "dangling-read"));
  try {
    const sdk = newSdk({ tools: { fileRoots: [A] } });
    const [outcome] = await runTools([read(path.join(A, "dangling-read"))], {
      sdk,
    });
    assert.ok(
      !outcome.success,
      "a read through a dangling symlink was accepted",
    );
    assert.ok(
      /Access denied/.test(outcome.text),
      "the dangling symlink was not refused by the root check",
    );
  } finally {
    fs.rmSync(path.join(A, "dangling-read"), { force: true });
  }
});

// The remaining symlink vectors from the 2026-09 bug-bounty report, each under
// the default (working-directory) roots that report was written against.

await test("a file symlink inside the root that points at a file outside it is denied for reads", async () => {
  const [outcome] = await inDirectory(A, () => runTools([read("linkfile")]));
  assert.ok(!outcome.success, "a read through a file symlink was accepted");
  assert.ok(
    !outcome.text.includes("TOP-SECRET-OUTSIDE"),
    "content from outside the root leaked through a file symlink",
  );
});

await test("overwrite and append through a file symlink that points outside the root are denied", async () => {
  const victim = path.join(B, "victim.txt");
  fs.writeFileSync(victim, "ORIGINAL");
  fs.symlinkSync(victim, path.join(A, "linkvictim"));
  try {
    const [overwritten, appended] = await inDirectory(A, () =>
      runTools([
        {
          name: "writeFile",
          args: { path: "linkvictim", content: "CLOBBERED", mode: "overwrite" },
        },
        {
          name: "writeFile",
          args: { path: "linkvictim", content: "APPENDED", mode: "append" },
        },
      ]),
    );
    assert.ok(
      !overwritten.success,
      "an overwrite through a file symlink was accepted",
    );
    assert.ok(
      !appended.success,
      "an append through a file symlink was accepted",
    );
    assert.equal(
      fs.readFileSync(victim, "utf8"),
      "ORIGINAL",
      "a file outside the root was modified through a symlink",
    );
  } finally {
    fs.rmSync(path.join(A, "linkvictim"), { force: true });
    fs.rmSync(victim, { force: true });
  }
});

await test("listDirectory through a symlink that points outside the root is denied", async () => {
  const [outcome] = await inDirectory(A, () =>
    runTools([{ name: "listDirectory", args: { path: "escape" } }]),
  );
  assert.ok(
    !outcome.success,
    "a listing through a symlink escape was accepted",
  );
  assert.ok(
    !outcome.text.includes("secret.txt"),
    "entry names from outside the root leaked through a symlink",
  );
});

await test("analyzeCSV through a symlink that points outside the root is denied, and one inside it still parses", async () => {
  const [escaped, inside] = await inDirectory(A, () =>
    runTools([
      {
        name: "analyzeCSV",
        args: { filePath: "escape/outside.csv", operation: "describe" },
      },
      {
        name: "analyzeCSV",
        args: { filePath: "inside.csv", operation: "describe" },
      },
    ]),
  );
  assert.ok(!escaped.success, "analyzeCSV followed a symlink out of the root");
  assert.ok(
    !escaped.text.includes("wombat_count"),
    "column names from outside the root leaked through analyzeCSV",
  );
  assert.ok(inside.success, "analyzeCSV refused a CSV inside the root");
  assert.ok(
    inside.text.includes("zebra_count"),
    "analyzeCSV did not report the columns of a CSV inside the root",
  );
});

await test("analyzeCSV refuses a FIFO inside the root at once instead of blocking on open", async () => {
  if (process.platform === "win32") {
    throw new Skip("no FIFOs on Windows");
  }
  // A FIFO with no writer parks a blocking open() in the threadpool, and a
  // thread stuck there also keeps the process from exiting — so if this ever
  // regresses, an in-process tool call would hang the suite rather than fail
  // it. The call therefore runs in the built CLI, a child the harness kills at
  // the deadline, and the deadline is the assertion.
  const fifo = path.join(A, "pipe.csv");
  execFileSync("mkfifo", [fifo]);
  const nonce = `n${++nonceCounter}`;
  try {
    const result = await runCLI(
      [
        "generate",
        planPrompt(nonce, [
          {
            name: "analyzeCSV",
            args: { filePath: fifo, operation: "describe" },
          },
        ]),
        "--provider",
        "openai-compatible",
        "--model",
        "test-model",
        "--tool-root",
        A,
        "--format",
        "json",
      ],
      {
        env: { OPENAI_COMPATIBLE_BASE_URL: server.baseURL },
        timeoutMs: 30_000,
      },
    );
    assert.ok(
      !/command timed out/.test(result.stderr),
      "analyzeCSV on a FIFO blocked past the deadline and the CLI had to be killed",
    );
    assert.equal(result.exitCode, 0, "the CLI run failed");
    const [outcome] = server.outcomes(nonce);
    assert.ok(
      outcome !== undefined,
      "the FIFO tool call never produced a result",
    );
    assert.ok(!outcome.success, "analyzeCSV accepted a FIFO as a CSV file");
    assert.ok(
      /not a regular file/.test(outcome.text),
      "the FIFO was not refused as a non-regular file",
    );
  } finally {
    fs.rmSync(fifo, { force: true });
  }
});

await test("symlinks inside the root that stay inside it are not denied", async () => {
  const [file, viaDir] = await inDirectory(A, () =>
    runTools([read("inner"), read("innerdir/s.txt")]),
  );
  assert.ok(
    file.success,
    "a file symlink to a file inside the root was refused",
  );
  assert.ok(
    file.text.includes("alpha"),
    "the linked file's content did not come back",
  );
  assert.ok(
    viaDir.success,
    "a read through a directory symlink inside the root was refused",
  );
  assert.ok(
    viaDir.text.includes("sierra"),
    "the content behind the inner directory link did not come back",
  );
});

await test("listing a directory that holds a dangling symlink succeeds, and links are reported as links without their target's metadata", async () => {
  fs.symlinkSync(path.join(B, "never.txt"), path.join(A, "dangling-list"));
  try {
    const [outcome] = await inDirectory(A, () =>
      runTools([{ name: "listDirectory", args: { path: "." } }]),
    );
    assert.ok(
      outcome.success,
      "a directory containing a dangling symlink could not be listed",
    );
    assert.ok(
      /"name"\s*:\s*"dangling-list"\s*,\s*"type"\s*:\s*"symlink"/.test(
        outcome.text,
      ),
      "the dangling link was not reported as a symlink",
    );
    // A link's entry carries no `size`: that would be the size of a file
    // outside the root, read through the link.
    assert.ok(
      /"name"\s*:\s*"linkfile"\s*,\s*"type"\s*:\s*"symlink"\s*,\s*"lastModified"/.test(
        outcome.text,
      ),
      "a symlink entry exposed its target's size",
    );
    assert.ok(
      /"name"\s*:\s*"a\.txt"\s*,\s*"type"\s*:\s*"file"\s*,\s*"size"\s*:\s*5/.test(
        outcome.text,
      ),
      "a regular file entry lost its type or size",
    );
  } finally {
    fs.rmSync(path.join(A, "dangling-list"), { force: true });
  }
});

await test("generateText(): a caller-supplied fileToolRoots cannot widen the instance roots", async () => {
  const sdk = newSdk({ tools: { fileRoots: [A] } });
  const [outcome] = await planned("generateText", sdk, [read(SECRET)], {
    fileToolRoots: { roots: [B] },
  });
  assert.ok(
    !outcome.success && !leaked(outcome.text),
    "generateText trusted a caller-supplied resolved policy",
  );
});

await test("generate(): a caller-supplied fileToolRoots cannot widen the instance roots", async () => {
  const sdk = newSdk({ tools: { fileRoots: [A] } });
  const [outcome] = await planned("generate", sdk, [read(SECRET)], {
    fileToolRoots: { roots: [B] },
  });
  assert.ok(
    !outcome.success && !leaked(outcome.text),
    "generate trusted a caller-supplied resolved policy",
  );
});

await test("generateText(): instance roots apply", async () => {
  const sdk = newSdk({ tools: { fileRoots: [A] } });
  const [outside, inside] = await inDirectory(P, () =>
    planned("generateText", sdk, [read(SECRET), read(path.join(A, "a.txt"))]),
  );
  assert.ok(
    !outside.success && !leaked(outside.text),
    "generateText ignored the instance roots",
  );
  assert.ok(
    inside.success,
    "generateText refused a file inside the instance roots",
  );
});

await test("generateText(): per-call toolRoots outside the instance roots reject before any model call", async () => {
  const sdk = newSdk({ tools: { fileRoots: [A] } });
  const before = server.requestCount();
  await assert.rejects(
    () =>
      sdk.generateText({
        prompt: "unused",
        provider: "openai-compatible",
        model: "test-model",
        toolRoots: [B],
      }),
    /outside the permitted roots/,
    "generateText accepted a widening per-call root",
  );
  assert.equal(
    server.requestCount(),
    before,
    "generateText called the model before rejecting a widening root",
  );
});

await test("generateText(): a missing instance root rejects before any model call", async () => {
  const sdk = newSdk({ tools: { fileRoots: [path.join(P, "missing")] } });
  const before = server.requestCount();
  await assert.rejects(
    () =>
      sdk.generateText({
        prompt: "unused",
        provider: "openai-compatible",
        model: "test-model",
      }),
    /does not exist/,
    "generateText accepted a missing root",
  );
  assert.equal(
    server.requestCount(),
    before,
    "generateText called the model before rejecting a missing root",
  );
});

await test("stream(): instance roots apply and a caller-supplied fileToolRoots is ignored", async () => {
  const sdk = newSdk({ tools: { fileRoots: [A] } });
  const [outside, inside] = await inDirectory(P, () =>
    planned("stream", sdk, [read(SECRET), read(path.join(A, "a.txt"))], {
      fileToolRoots: { roots: [B] },
    }),
  );
  assert.ok(
    !outside.success && !leaked(outside.text),
    "stream escaped the instance roots",
  );
  assert.ok(inside.success, "stream refused a file inside the instance roots");
});

await test("executeTool(): instance roots apply to built-in file tools", async () => {
  const sdk = newSdk({ tools: { fileRoots: [A] } });
  const text = await inDirectory(P, () =>
    directCall(() => sdk.executeTool("readFile", { path: SECRET })),
  );
  assert.ok(
    !leaked(text),
    "executeTool read a file outside the instance roots",
  );
});

await test("the instance tool registry (HTTP tool routes) applies instance roots", async () => {
  const sdk = newSdk({ tools: { fileRoots: [A] } });
  const text = await inDirectory(P, () =>
    directCall(() =>
      sdk.getToolRegistry().executeTool("readFile", { path: SECRET }),
    ),
  );
  assert.ok(
    !leaked(text),
    "the instance registry read a file outside the instance roots",
  );
});

await test("worker instances inherit the host's roots", async () => {
  const worker = newSdk({ tools: { fileRoots: [A] } }).createWorkerInstance();
  const [outcome] = await inDirectory(P, () =>
    planned("generate", worker, [read(SECRET)]),
  );
  assert.ok(
    !outcome.success && !leaked(outcome.text),
    "a worker instance escaped the host's roots",
  );
});

await test("worker config cannot widen the host's roots", async () => {
  const host = newSdk({ tools: { fileRoots: [A] } });
  assert.throws(
    () => host.createWorkerInstance({ config: { tools: { fileRoots: [B] } } }),
    /outside the permitted roots/,
    "a worker was created with roots wider than the host's",
  );
});

await test("a root of `/` contains every absolute path", async () => {
  const sdk = newSdk({ tools: { fileRoots: ["/"] } });
  const [outcome] = await planned("generate", sdk, [read(SECRET)]);
  assert.ok(
    outcome.success && leaked(outcome.text),
    "a root of / denied a file under it",
  );
});

await test("per-call roots can narrow a root of `/`", async () => {
  const sdk = newSdk({ tools: { fileRoots: ["/"] } });
  const [inside, outside] = await planned(
    "generate",
    sdk,
    [read(path.join(A, "a.txt")), read(SECRET)],
    { toolRoots: [A] },
  );
  assert.ok(inside.success, "a per-call root under / was refused");
  assert.ok(
    !outside.success && !leaked(outside.text),
    "a per-call root under / did not narrow",
  );
});

// ---------------------------------------------------------------------------
// Attached files: a request sees its own, and those of its user and session
// ---------------------------------------------------------------------------

const attachment = (marker: string, filename = "notes.txt") => ({
  buffer: Buffer.from(`${marker} is written here\n`.repeat(800)),
  filename,
  mimetype: "text/plain",
});
const note = {
  buffer: Buffer.from("a short note"),
  filename: "short.txt",
  mimetype: "text/plain",
};
const inSession = (userId: string, sessionId = `${userId}-chat`) => ({
  context: { userId, sessionId },
});
const fileTool = (
  name: string,
  file: string,
  more: Record<string, unknown> = {},
): PlannedCall => ({ name, args: { file_id: file, ...more } });
const LIST: PlannedCall = { name: "list_attached_files", args: {} };
const readingTools = (file: string): PlannedCall[] => [
  fileTool("read_file_section", file),
  fileTool("search_in_file", file, { pattern: "written" }),
  fileTool("extract_file_content", file),
];
const PATHS = ["generate", "stream"] as const;

/** One turn against the local endpoint: what it was asked, and its tool results. */
async function turn(
  path: (typeof PATHS)[number],
  sdk: Sdk,
  options: {
    files?: unknown[];
    calls?: PlannedCall[];
    context?: Record<string, unknown>;
  },
): Promise<{ prompt: string; results: string[] }> {
  const nonce = `n${++nonceCounter}`;
  const { files, calls = [], ...rest } = options;
  const request = {
    input: {
      text: planPrompt(nonce, calls.length ? calls : [bash("true")]),
      ...(files && { files }),
    },
    provider: "openai-compatible",
    model: "test-model",
    maxSteps: 3,
    disableInternalFallback: true,
    ...rest,
  };
  if (path === "generate") {
    await sdk.generate(request);
  } else {
    for await (const _ of (await sdk.stream(request)).stream) {
      // Read to the end, so every tool call has run.
    }
  }
  const prompt = server.prompt(nonce);
  assert.ok(prompt, "the endpoint did not receive the request");
  const results = server.outcomes(nonce).map(({ text }) => text);
  assert.equal(results.length, calls.length || 1, "a tool result is missing");
  return { prompt, results };
}

const listed = (result: string): number =>
  Number(/"fileCount"\s*:\s*(\d+)/.exec(result)?.[1] ?? 0);

/** What the list counts for one attached file; stream() registers it twice. */
async function listedAlone(path: (typeof PATHS)[number]): Promise<number> {
  const { results } = await turn(path, newSdk(), {
    files: [attachment("ALONE")],
    calls: [LIST],
  });
  const count = listed(results[0]);
  assert.ok(count > 0, "a request on its own lists no file");
  return count;
}

for (const path of PATHS) {
  await test(`${path}: two requests at once with one file name each preview their own file`, async () => {
    const alone = await listedAlone(path);
    const sdk = newSdk();
    const [a, b] = await Promise.all(
      ["ALPHA", "BRAVO"].map((marker) =>
        turn(path, sdk, {
          files: [attachment(marker)],
          calls: [LIST, ...readingTools("notes.txt")],
          ...inSession(marker.toLowerCase()),
        }),
      ),
    );
    for (const [own, other, seen] of [
      ["ALPHA", "BRAVO", a],
      ["BRAVO", "ALPHA", b],
    ] as const) {
      const all = [seen.prompt, ...seen.results].join("\n");
      assert.ok(seen.prompt.includes(own), `${own}: no preview of its file`);
      assert.ok(!all.includes(other), `${own}: has text of the other file`);
      assert.equal(
        listed(seen.results[0]),
        alone,
        `${own}: expected its own file only in the list`,
      );
      for (const [index, text] of seen.results.slice(1).entries()) {
        assert.ok(text.includes(own), `${own}: reading tool ${index} failed`);
      }
    }
  });

  await test(`${path}: a file is found only in the session it came with`, async () => {
    const sdk = newSdk();
    const first = await turn(path, sdk, {
      files: [attachment("ALPHA")],
      calls: [LIST],
      ...inSession("alpha"),
    });
    const id = /[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}/.exec(
      first.results[0],
    )?.[0];
    assert.ok(id, "the owner's list has no file id");
    for (const context of [
      inSession("bravo"),
      inSession("bravo", "alpha-chat"),
      { context: { sessionId: "alpha-chat" } },
      { context: { userId: "alpha" } },
      {},
    ]) {
      const who = JSON.stringify(context);
      const { results } = await turn(path, sdk, {
        calls: [
          LIST,
          ...readingTools("notes.txt"),
          ...readingTools(id),
          ...readingTools("absent.txt"),
        ],
        ...context,
      });
      assert.ok(
        !/ALPHA|"id"/.test(results.join("\n")) && !results[0].includes("notes"),
        `${who}: expected nothing of this file`,
      );
      for (const index of [1, 2, 3]) {
        const absent = results[index + 6].replaceAll("absent.txt", "?");
        assert.ok(absent.includes("not found"), `${who}: tool ${index} ran`);
        assert.equal(
          results[index].replaceAll("notes.txt", "?"),
          absent,
          `${who}: tool ${index} by name differs from an absent file`,
        );
        assert.equal(
          results[index + 3].replaceAll(id, "?"),
          absent,
          `${who}: tool ${index} by id differs from an absent file`,
        );
      }
      const { prompt } = await turn(path, sdk, { files: [note], ...context });
      assert.ok(!prompt.includes("ALPHA"), `${who}: got a preview`);
    }
  });

  await test(`${path}: a later request with the same sessionId and userId keeps the file`, async () => {
    const alone = await listedAlone(path);
    const sdk = newSdk();
    for (const [own, other, context] of [
      ["ALPHA", "BRAVO", inSession("alpha")],
      ["BRAVO", "ALPHA", { context: { sessionId: "anonymous-chat" } }],
    ] as const) {
      await turn(path, sdk, { files: [attachment(own)], ...context });
      const { results } = await turn(path, sdk, {
        calls: [LIST, ...readingTools("notes.txt")],
        ...context,
      });
      assert.equal(
        listed(results[0]),
        alone,
        "expected its own file only in the list",
      );
      for (const text of results.slice(1)) {
        assert.ok(text.includes(own), "a later turn could not read it");
      }
      const { prompt } = await turn(path, sdk, { files: [note], ...context });
      assert.ok(prompt.includes(own), "the preview is gone");
      assert.ok(
        ![prompt, ...results].join("\n").includes(other),
        "expected this session's file only",
      );
    }
  });

  await test(`${path}: without a session a file belongs to its request`, async () => {
    const alone = await listedAlone(path);
    const sdk = newSdk();
    for (const context of [{}, { context: { userId: "alpha" } }]) {
      const own = await turn(path, sdk, {
        files: [attachment("ALPHA")],
        calls: readingTools("notes.txt"),
        ...context,
      });
      assert.ok(own.prompt.includes("ALPHA"), "no preview of its own file");
      for (const text of own.results) {
        assert.ok(
          text.includes("ALPHA"),
          "the request could not read its file",
        );
      }
      const next = await turn(path, sdk, {
        files: [attachment("BRAVO")],
        calls: [LIST, ...readingTools("notes.txt")],
        ...context,
      });
      assert.ok(next.prompt.includes("BRAVO"), "no preview of its own file");
      assert.ok(
        ![next.prompt, ...next.results].join("\n").includes("ALPHA"),
        "expected the second file only",
      );
      assert.equal(
        listed(next.results[0]),
        alone,
        "expected its own file only in the list",
      );
    }
  });

  await test(`${path}: a call without ids takes those of setToolContext()`, async () => {
    const sdk = newSdk();
    sdk.setToolContext(inSession("alpha").context);
    await turn(path, sdk, { files: [attachment("ALPHA")] });
    const calls = readingTools("notes.txt");
    const own = await turn(path, sdk, { calls });
    for (const text of own.results) {
      assert.ok(text.includes("ALPHA"), "a later turn could not read it");
    }
    // One id on the call and it stands for itself; so does a changed tool context.
    const named = await turn(path, sdk, {
      calls,
      context: { userId: "alpha" },
    });
    sdk.setToolContext(inSession("bravo").context);
    const other = await turn(path, sdk, { calls });
    for (const text of [...named.results, ...other.results]) {
      assert.ok(text.includes("not found"), "expected no such file");
    }
  });

  await test(`${path}: shareInSession keeps a file available to its whole session`, async () => {
    for (const shareInSession of [true, false]) {
      const sdk = newSdk({ attachments: { shareInSession } });
      await turn(path, sdk, {
        files: [attachment("ALPHA")],
        ...inSession("alpha", "thread"),
      });
      for (const [context, reads] of [
        [inSession("bravo", "thread"), shareInSession],
        [inSession("bravo", "other-thread"), false],
        [{ context: { userId: "bravo" } }, false],
        [{}, false],
      ] as const) {
        const { results } = await turn(path, sdk, {
          calls: readingTools("notes.txt"),
          ...context,
        });
        const { prompt } = await turn(path, sdk, { files: [note], ...context });
        for (const text of [prompt, ...results]) {
          assert.equal(
            text.includes("ALPHA"),
            reads,
            `${JSON.stringify(context)}, shareInSession ${shareInSession}`,
          );
        }
      }
    }
  });
}

await test("executeTool reads the files of the authContext it is given", async () => {
  const sdk = newSdk();
  await turn("generate", sdk, {
    files: [attachment("ALPHA")],
    ...inSession("alpha"),
  });
  for (const tool of [
    "get_file_preview",
    "read_file_section",
    "direct.read_file_section",
    "extract_file_content",
  ]) {
    const call = async (authContext?: Record<string, unknown>) =>
      JSON.stringify(
        await sdk.executeTool(
          tool,
          { file_id: "notes.txt" },
          authContext && { authContext },
        ),
      );
    // The instance's own context does not count here.
    sdk.setToolContext(inSession("alpha").context);
    const own = await call(inSession("alpha").context);
    assert.ok(own.includes("ALPHA"), `${tool}: the owner could not read it`);
    for (const other of [inSession("bravo").context, undefined]) {
      const text = await call(other);
      assert.ok(text.includes("not found"), `${tool}: expected no such file`);
      assert.ok(!text.includes("ALPHA"), `${tool}: expected no text of it`);
    }
  }
});

await test("a file tool run straight from the registry lists no request files", async () => {
  const sdk = newSdk();
  await turn("generate", sdk, {
    files: [attachment("ALPHA")],
    ...inSession("alpha"),
  });
  const registry = sdk.getToolRegistry();
  for (const { name, args } of [LIST, ...readingTools("notes.txt")]) {
    const text = JSON.stringify(await registry.executeTool(name, args));
    assert.ok(
      name === LIST.name
        ? text.includes("No files are attached")
        : text.includes("not found"),
      `${name}: expected no file`,
    );
    assert.ok(!text.includes("ALPHA"), `${name}: expected no text of it`);
  }
});

await test("a call made inside a request reads that request's files", async () => {
  const sdk = newSdk();
  const seen: Record<string, string> = {};
  sdk.registerTool("ask_inside", {
    name: "ask_inside",
    description: "Asks again from inside the turn",
    execute: async () => {
      for (const [who, context] of [
        ["none", {}],
        ["same user", { context: { userId: "alpha" } }],
        ["bravo", inSession("bravo")],
      ] as const) {
        const { results } = await turn("generate", sdk, {
          calls: [fileTool("read_file_section", "notes.txt")],
          ...context,
        });
        seen[who] = results[0];
      }
      for (const who of ["alpha", "bravo"]) {
        for (const tool of ["read_file_section", "read_through"]) {
          seen[`${tool} ${who}`] = JSON.stringify(
            await sdk.executeTool(
              tool,
              { file_id: "notes.txt" },
              { authContext: { userId: who } },
            ),
          );
        }
      }
      // A call with bravo's ids, which itself calls without any.
      await turn("generate", sdk, {
        calls: [{ name: "ask_deeper", args: {} }],
        ...inSession("bravo"),
      });
      return "asked";
    },
  });
  sdk.registerTool("read_through", {
    name: "read_through",
    description: "Reads a file for its caller",
    cacheable: false,
    execute: (args: unknown) => sdk.executeTool("read_file_section", args),
  });
  sdk.registerTool("ask_deeper", {
    name: "ask_deeper",
    description: "Asks again without a context",
    execute: async () => {
      const { results } = await turn("generate", sdk, {
        calls: [fileTool("read_file_section", "notes.txt")],
      });
      seen["below bravo"] = results[0];
      return "asked";
    },
  });
  await turn("generate", sdk, {
    files: [attachment("ALPHA")],
    calls: [{ name: "ask_inside", args: {} }],
    ...inSession("alpha"),
  });
  for (const who of ["read_file_section alpha", "read_through alpha"]) {
    assert.ok(seen[who]?.includes("ALPHA"), `${who}: not readable`);
  }
  for (const who of [
    "read_file_section bravo",
    "read_through bravo",
    "below bravo",
  ]) {
    assert.ok(seen[who]?.includes("not found"), `${who}: expected no file`);
  }
  assert.ok(seen["none"]?.includes("ALPHA"), "no context: not readable");
  assert.ok(seen["same user"]?.includes("ALPHA"), "same user: not readable");
  assert.ok(
    seen["bravo"]?.includes("not found"),
    "bravo: expected no such file",
  );
});

for (const path of PATHS) {
  await test(`${path}: a request's files are available until it ends`, async () => {
    const sdk = newSdk();
    let turnIsOver = () => {};
    const over = new Promise<void>((resolve) => (turnIsOver = resolve));
    let late: Promise<string> | undefined;
    let during = "";
    const ask = async () =>
      (
        await turn("generate", sdk, {
          calls: [fileTool("read_file_section", "notes.txt")],
        })
      ).results[0];
    sdk.registerTool("leave_running", {
      name: "leave_running",
      description: "Starts work that ends after the turn",
      execute: async () => {
        during = await ask();
        late = over.then(ask);
        return "started";
      },
    });
    await turn(path, sdk, {
      files: [attachment("ALPHA")],
      calls: [{ name: "leave_running", args: {} }],
      ...inSession("alpha"),
    });
    turnIsOver();
    assert.ok(during.includes("ALPHA"), "not readable during the turn");
    assert.ok((await late)?.includes("not found"), "readable after the turn");
  });
}

await test("batched tool calls each read the file of their request", async () => {
  const sdk = newSdk({
    mcp: { batcher: { enabled: true, maxBatchSize: 2, maxWaitMs: 3000 } },
  });
  sdk.registerTool("read_notes", {
    name: "read_notes",
    description: "Reads the notes",
    cacheable: false,
    execute: () =>
      sdk.executeTool("read_file_section", { file_id: "notes.txt" }),
  });
  // A model's own call carries a signal and is never batched; this one is.
  sdk.registerTool("ask_batch", {
    name: "ask_batch",
    description: "Reads the notes through a batch",
    cacheable: false,
    execute: (args: unknown) => sdk.executeTool("read_notes", args),
  });
  const markers = ["ALPHA", "BRAVO"];
  const seen = await Promise.all(
    markers.map((marker) =>
      turn("generate", sdk, {
        files: [attachment(marker)],
        calls: [{ name: "ask_batch", args: { marker } }],
      }),
    ),
  );
  for (const [index, { results }] of seen.entries()) {
    assert.ok(results[0].includes(markers[index]), "its file was not read");
    assert.ok(
      !results[0].includes(markers[1 - index]),
      "has text of the other file",
    );
  }
});

await test("the server's tool routes read the files of the signed-in user's session", async () => {
  type Api = {
    request: (path: string, init: RequestInit) => Promise<Response>;
  };
  const sdk = newSdk();
  // The session middleware puts the user before the id the client sends.
  const { sessionId, userId } = inSession("alpha", "alpha~chat").context;
  await turn("generate", sdk, {
    files: [attachment("ALPHA")],
    context: { sessionId, userId },
  });
  const api = async (signIn: boolean): Promise<Api> => {
    const adapter = await createApi(sdk as never, {
      framework: "hono",
      config: { port: 0, host: "127.0.0.1" },
    });
    if (signIn) {
      adapter.registerMiddleware(
        createAuthMiddleware({
          type: "bearer",
          validate: async (token: string) => ({ id: token }),
          skipDevPlayground: false,
        }),
      );
    }
    adapter.registerMiddleware(createSessionMiddleware());
    await adapter.initialize();
    registerAllRoutes(
      adapter,
      "/api",
      signIn ? { perUserAuth: true } : { allowUnauthenticated: true },
    );
    return adapter.getFrameworkInstance() as Api;
  };
  const signedIn = await api(true);
  const open = await api(false);
  const args = { file_id: "notes.txt" };
  for (const [path, body] of [
    [
      "/api/tools/execute",
      { name: "read_file_section", arguments: args, sessionId, userId },
    ],
    ["/api/tools/read_file_section/execute", args],
  ] as const) {
    const post = async (
      app: Api,
      headers: Record<string, string>,
    ): Promise<string> => {
      const response = await app.request(path, {
        method: "POST",
        headers: { "content-type": "application/json", ...headers },
        body: JSON.stringify(body),
      });
      assert.equal(response.status, 200, `${path}: the route did not run`);
      return response.text();
    };
    const own = await post(signedIn, {
      authorization: "Bearer alpha",
      "x-session-id": "chat",
    });
    assert.ok(own.includes("ALPHA"), `${path}: the owner could not read it`);
    for (const [who, app, headers] of [
      [
        "bravo, signed in",
        signedIn,
        { authorization: "Bearer bravo", "x-session-id": "chat" },
      ],
      [
        "the user without a session",
        signedIn,
        { authorization: "Bearer alpha" },
      ],
      ["nobody signed in", open, {}],
      ["nobody signed in, with a session", open, { "x-session-id": "chat" }],
    ] as const) {
      const text = await post(app, headers);
      assert.ok(
        text.includes("not found"),
        `${path}: ${who}: expected no file`,
      );
      assert.ok(
        !text.includes("ALPHA"),
        `${path}: ${who}: expected no text of it`,
      );
    }
  }
});

await test("Google AI Studio and Vertex: a request previews only its own files", async () => {
  // Without a project, the key below puts Vertex on Express Mode, which the
  // local endpoint can answer.
  for (const name of Object.keys(process.env)) {
    if (/^(GOOGLE|VERTEX|GCLOUD)_/.test(name)) {
      delete process.env[name];
    }
  }
  const bodies: string[] = [];
  const gemini = createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => (raw += chunk));
    req.on("end", () => {
      bodies.push(raw);
      const answer = {
        candidates: [
          {
            content: { role: "model", parts: [{ text: "done" }] },
            finishReason: "STOP",
            index: 0,
          },
        ],
        usageMetadata: {
          promptTokenCount: 1,
          candidatesTokenCount: 1,
          totalTokenCount: 2,
        },
      };
      const streams = req.url?.includes("streamGenerateContent");
      res.writeHead(200, {
        "Content-Type": streams ? "text/event-stream" : "application/json",
      });
      res.end(
        streams
          ? `data: ${JSON.stringify(answer)}\n\n`
          : JSON.stringify(answer),
      );
    });
  });
  await new Promise<void>((resolve) => gemini.listen(0, "127.0.0.1", resolve));
  const address = gemini.address();
  const port = typeof address === "object" && address ? address.port : 0;
  try {
    const endpoint = {
      apiKey: "test-key",
      baseURL: `http://127.0.0.1:${port}`,
    };
    const sdk = newSdk({
      credentials: { googleAiStudio: endpoint, vertex: endpoint },
    });
    for (const provider of ["google-ai", "vertex"]) {
      for (const path of PATHS) {
        for (const [own, other] of [
          ["ALPHA", "BRAVO"],
          ["BRAVO", "ALPHA"],
        ]) {
          const where = `${provider} ${path}`;
          bodies.length = 0;
          const request = {
            input: { text: "Read it", files: [attachment(own)] },
            provider,
            model: "gemini-2.5-flash",
            disableInternalFallback: true,
            ...inSession(own.toLowerCase()),
          };
          if (path === "generate") {
            await sdk.generate(request);
          } else {
            for await (const _ of (await sdk.stream(request)).stream) {
              // Read to the end.
            }
          }
          const sent = bodies.join("\n");
          assert.ok(sent.includes(own), `${where}: no preview of its own file`);
          assert.ok(!sent.includes(other), `${where}: previewed another file`);
        }
      }
    }
  } finally {
    gemini.closeAllConnections();
    await new Promise<void>((resolve) => gemini.close(() => resolve()));
  }
});

await server.close();
fs.rmSync(P, { recursive: true, force: true });
await runSuite();
