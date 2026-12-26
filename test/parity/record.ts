/**
 * Wire-level parity harness. See README.md.
 *
 *   record.ts [--cases <dir>] [--only <text>] [--update] [--print]
 *             [--runner "<cmd>"] [--server "<cmd>"] [--http-only] [--jobs <n>]
 *             [--deadline <ms>]
 */
import { spawn } from "node:child_process";
import {
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { format } from "prettier";
import {
  comparable,
  differences,
  normalize,
  parseEvents,
  recordHeaders,
  type Scripted,
  scriptedBy,
  unwrapEnvelope,
} from "./compare.js";
import {
  decodeUtf8,
  losesNumbers,
  parsed,
  startFakeProvider,
} from "./fakeProvider.js";

const API_KEY = "sk-test-not-real";
/**
 * After a server's reply or a runner's exit, the record of provider requests is
 * taken once none has arrived for this long.
 */
const SETTLE_MS = 500;
/** A runtime that is still calling after this long fails the case. */
const SETTLE_LIMIT_MS = 10_000;
/** How long processes get to exit once told to, or once their leader has. */
const STOP_GRACE_MS = 5_000;
const here = fileURLToPath(new URL(".", import.meta.url));

const { values: args } = parseArgs({
  options: {
    cases: { type: "string", default: join(here, "cases") },
    only: { type: "string" },
    update: { type: "boolean", default: false },
    print: { type: "boolean", default: false },
    runner: { type: "string" },
    server: { type: "string" },
    "http-only": { type: "boolean", default: false },
    jobs: { type: "string", default: "4" },
    deadline: { type: "string", default: "180000" },
  },
});

// Node strips the types itself; a loader would only slow the import of dist.
const nodeCommand = (file: string) => [process.execPath, join(here, file)];
if (args.update && (args.runner || args.server)) {
  console.error("--update records the TypeScript path only");
  process.exit(2);
}
const jobs = Number(args.jobs);
if (!Number.isInteger(jobs) || jobs < 1) {
  console.error("--jobs takes a positive whole number");
  process.exit(2);
}
/**
 * How long one case may take, in milliseconds: one deadline over the start of
 * the runtime, its reply or its exit, and the settling.
 */
const CASE_DEADLINE_MS = Number(args.deadline);
if (!Number.isInteger(CASE_DEADLINE_MS) || CASE_DEADLINE_MS < 1) {
  console.error("--deadline takes a positive whole number");
  process.exit(2);
}
if (args.runner?.trim() === "" || args.server?.trim() === "") {
  console.error("--runner and --server take a command");
  process.exit(2);
}
// Children run in an empty directory, so they need the full path.
const casesDir = resolve(args.cases);
// A foreign runtime runs only the cases it was asked to run: nothing falls
// back to TypeScript.
const foreign = Boolean(args.runner || args.server);
const runnerCommand = args.runner?.split(/\s+/) ?? nodeCommand("tsRunner.ts");
const serverCommand = args.server?.split(/\s+/) ?? nodeCommand("tsServer.ts");

// An empty home and working directory keep developer config and .env files out.
const sandbox = mkdtempSync(join(tmpdir(), "neurolink-parity-"));

/** Process groups of the children still running. */
const running = new Set<number>();

/**
 * Kills a child and everything it started. Each child leads its own process
 * group, so a launcher cannot leave its server behind.
 */
function killGroup(pid: number): void {
  try {
    // Windows has no process groups; only the child itself is reached there.
    process.kill(process.platform === "win32" ? pid : -pid, "SIGKILL");
  } catch {
    // Already gone.
  }
}

// A detached child does not receive the terminal's signals.
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
  process.once(signal, () => {
    running.forEach(killGroup);
    try {
      removeSandbox();
    } catch {
      // The exit status already says that the run did not finish.
    }
    process.exit(1);
  });
}

const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));

/** Signals a child's process group; false when nothing is left in it. */
function signalGroup(pid: number, signal: NodeJS.Signals | 0): boolean {
  try {
    // Windows has no process groups; only the child itself is reached there.
    process.kill(process.platform === "win32" ? pid : -pid, signal);
    return true;
  } catch {
    return false;
  }
}

function start(
  command: string[],
  env: Record<string, string>,
  marker: string,
  deadline: AbortSignal,
): {
  line: Promise<string>;
  finished: () => Promise<void>;
  stopServer: () => Promise<void>;
  kill: () => Promise<void>;
} {
  const child = spawn(command[0], command.slice(1), {
    cwd: sandbox,
    env: {
      PATH: process.env.PATH ?? "",
      HOME: sandbox,
      TMPDIR: tmpdir(),
      NODE_COMPILE_CACHE: join(sandbox, "compile-cache"),
      ...env,
    },
    stdio: ["ignore", "pipe", "pipe"],
    detached: process.platform !== "win32",
  });
  const pid = child.pid;
  if (pid) {
    running.add(pid);
  }
  // `close` comes once every process holding the pipes has gone.
  let shut = false;
  child.once("close", () => {
    shut = true;
  });
  /** True once the child and everything in its group has gone. */
  let over = false;
  const gone = async (within: number, stopAt?: AbortSignal) => {
    // The system may give a finished group's number to another process.
    if (over) {
      return true;
    }
    const until = Date.now() + within;
    while (
      !shut ||
      (process.platform !== "win32" && pid && signalGroup(pid, 0))
    ) {
      if (Date.now() > until || stopAt?.aborted) {
        return false;
      }
      await sleep(10);
    }
    over = true;
    if (pid) {
      running.delete(pid);
    }
    return true;
  };
  const kill = async () => {
    if (pid && !over) {
      killGroup(pid);
      running.delete(pid);
    }
    await gone(STOP_GRACE_MS);
  };
  let output = "";
  let errors = "";
  // Split on newlines only: U+2028 and U+2029 are data.
  const marked = () =>
    output.split("\n").filter((text) => text.startsWith(`${marker} `));
  const line = new Promise<string>((resolve, reject) => {
    const late = () =>
      reject(new Error(`no ${marker} line within ${CASE_DEADLINE_MS} ms`));
    if (deadline.aborted) {
      late();
    }
    deadline.addEventListener("abort", late, { once: true });
    // A character split between two chunks must not be decoded in halves.
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (data) => {
      output += data;
      const [first] = marked();
      // The last piece of the split is a line only once its newline is in.
      if (first !== undefined && output.includes(`${first}\n`)) {
        resolve(first.slice(marker.length + 1));
      }
    });
    child.stderr.on("data", (data) => {
      errors = (errors + data).slice(-2000);
    });
    child.once("error", reject);
    child.once("close", (code) => {
      reject(
        new Error(`exited ${code} before printing ${marker}: ${errors.trim()}`),
      );
    });
  });
  const status = () => child.signalCode ?? child.exitCode;
  /** A runner ends by itself: status 0, nothing left running, one record. */
  const finished = async () => {
    while (status() === null) {
      deadline.throwIfAborted();
      await sleep(10);
    }
    if (status() !== 0) {
      throw new Error(`after ${marker} the exit status was ${status()}, not 0`);
    }
    if (!(await gone(STOP_GRACE_MS, deadline))) {
      deadline.throwIfAborted();
      throw new Error("the runner left a process running");
    }
    if (marked().length > 1) {
      throw new Error(`more than one ${marker} line`);
    }
  };
  /**
   * A server is still running when told to stop, and then ends: by the signal,
   * or with status 0 or 143.
   */
  const stopServer = async () => {
    if (status() !== null) {
      throw new Error(
        `the server exited (${status()}) before it was stopped: ${errors.trim()}`,
      );
    }
    if (pid) {
      signalGroup(pid, "SIGTERM");
    }
    if (!(await gone(STOP_GRACE_MS))) {
      throw new Error(`the server did not stop within ${STOP_GRACE_MS} ms`);
    }
    if (![0, 143, "SIGTERM"].includes(status() ?? "")) {
      throw new Error(`the stopped server exited with ${status()}`);
    }
  };
  return { line, finished, stopServer, kill };
}

/** Waits until the provider has been left alone for `SETTLE_MS`. */
async function settle(
  lastActivity: () => number,
  deadline?: AbortSignal,
): Promise<void> {
  const since = Date.now();
  while (Date.now() - Math.max(since, lastActivity()) < SETTLE_MS) {
    deadline?.throwIfAborted();
    if (Date.now() - since >= SETTLE_LIMIT_MS) {
      throw new Error(
        `the runtime was still calling the provider after ${SETTLE_LIMIT_MS} ms`,
      );
    }
    await sleep(20);
  }
  deadline?.throwIfAborted();
}

async function readClientResponse(
  response: Response,
  unwrap: boolean,
  scripted: Scripted,
  timedOut: AbortSignal,
): Promise<Record<string, unknown>> {
  const contentType = (response.headers.get("content-type") ?? "").split(
    ";",
  )[0];
  const head = {
    status: response.status,
    headers: recordHeaders(response.headers, scripted),
  };
  const streamed = contentType === "text/event-stream";
  const chunks: Uint8Array[] = [];
  let cut = false;
  try {
    for await (const chunk of response.body ?? []) {
      chunks.push(chunk as Uint8Array);
    }
  } catch (error) {
    // A reply that never ended is not one that broke off.
    if (!streamed || timedOut.aborted) {
      throw error;
    }
    cut = true;
  }
  const { text, invalidUtf8 } = decodeUtf8(Buffer.concat(chunks));
  const bytes = invalidUtf8 ? { invalidUtf8 } : {};
  if (!streamed) {
    const body = parsed(text);
    return { ...head, body: unwrap ? unwrapEnvelope(body) : body, ...bytes };
  }
  return { ...head, ...parseEvents(text), ...bytes, ...(cut ? { cut } : {}) };
}

/** What a runner reports. Everything else the harness observes itself. */
const RUNNER_FIELDS = new Set([
  "events",
  "toolEvents",
  "toolInvocations",
  "result",
  "error",
]);

function runnerRecord(line: string): Record<string, unknown> {
  const record: unknown = JSON.parse(line);
  if (losesNumbers(line)) {
    throw new Error("the runner's record holds a number JSON cannot keep");
  }
  if (!record || typeof record !== "object" || Array.isArray(record)) {
    throw new Error("the runner's record is not a JSON object");
  }
  const owned = Object.keys(record).filter((name) => !RUNNER_FIELDS.has(name));
  if (owned.length) {
    throw new Error(`the runner printed a field the harness owns: ${owned}`);
  }
  return record as Record<string, unknown>;
}

/**
 * The URL a server under test printed. The fake provider's own address would
 * make the harness's request look like one the server had sent.
 */
function serverUrl(line: string, upstream: string): string {
  const url = new URL(line);
  if (
    !["127.0.0.1", "localhost", "[::1]"].includes(url.hostname) ||
    url.port === new URL(upstream).port
  ) {
    throw new Error(`not a server of the runtime's own: ${line}`);
  }
  // A printed address may end with a slash.
  return line.trim().replace(/\/+$/, "");
}

async function run(file: string): Promise<Record<string, unknown>> {
  const parityCase = JSON.parse(readFileSync(file, "utf8"));
  const scripted = scriptedBy(parityCase);
  const startedAt = Date.now();
  const fake = await startFakeProvider(parityCase.replies);
  let child: ReturnType<typeof start> | undefined;
  try {
    const env = {
      PARITY_UPSTREAM_URL: fake.url,
      PARITY_PROVIDER: parityCase.provider.id,
      PARITY_CREDENTIALS_KEY:
        parityCase.provider.credentialsKey ?? parityCase.provider.id,
      PARITY_API_KEY: API_KEY,
    };
    const isHttp = parityCase.entry === "http.chat";
    // A runner is not shown what it is expected to report.
    const input = join(sandbox, basename(file));
    if (!isHttp) {
      const { entry, provider, input: options } = parityCase;
      writeFileSync(input, JSON.stringify({ entry, provider, input: options }));
    }
    const deadline = AbortSignal.timeout(CASE_DEADLINE_MS);
    child = start(
      isHttp ? serverCommand : [...runnerCommand, input, fake.url],
      env,
      isHttp ? "PARITY_LISTENING" : "PARITY_RECORD",
      deadline,
    );
    const line = await child.line;
    let caller: Record<string, unknown>;
    if (isHttp) {
      caller = await readClientResponse(
        await fetch(`${serverUrl(line, fake.url)}/v1/chat/completions`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(parityCase.input.body),
          // A redirect is what the caller gets, not a step to take for it.
          redirect: "manual",
          signal: deadline,
        }),
        !args.server,
        scripted,
        deadline,
      );
      // Calls made after the reply are part of the run, as are those a server
      // makes while stopping.
      await settle(fake.lastActivity, deadline);
      // Stopping has its own limits, so the deadline no longer counts.
      await child.stopServer();
      await settle(fake.lastActivity);
    } else {
      await child.finished();
      caller = runnerRecord(line);
      await settle(fake.lastActivity, deadline);
    }
    return normalize(
      { requests: fake.requests, ...caller },
      { upstream: fake.url, apiKey: API_KEY, scripted, startedAt },
    ) as Record<string, unknown>;
  } finally {
    await child?.kill();
    await fake.close();
  }
}

const selected = readdirSync(casesDir)
  .filter((name) => name.endsWith(".json"))
  .filter((name) => !args.only || name.includes(args.only))
  .sort()
  .map((name) => ({
    name,
    ...(JSON.parse(readFileSync(join(casesDir, name), "utf8")) as {
      entry: string;
      knownDefect?: string[];
    }),
  }));
const runtimeFor = (entry: string): string | undefined => {
  if (entry === "http.chat") {
    if (args.server) {
      return "foreign server";
    }
    return foreign ? undefined : "TypeScript";
  }
  if (args["http-only"]) {
    return undefined;
  }
  if (args.runner) {
    return "foreign runner";
  }
  return foreign ? undefined : "TypeScript";
};
const files = selected.filter(({ entry }) => runtimeFor(entry));

let failed = 0;
const queue = files.map(({ name }) => name);
async function worker(): Promise<void> {
  for (let name = queue.shift(); name; name = queue.shift()) {
    const file = join(casesDir, name);
    try {
      const actual = await run(file);
      const parityCase = JSON.parse(readFileSync(file, "utf8"));
      if (args.print) {
        process.stdout.write(`${JSON.stringify(actual, null, 2)}\n`);
      } else if (args.update) {
        parityCase.expected = actual;
        writeFileSync(
          file,
          await format(JSON.stringify(parityCase, null, 2), { parser: "json" }),
        );
        console.error(`recorded ${name}`);
      } else {
        const found = differences(
          comparable(parityCase.expected, foreign),
          comparable(actual, foreign),
        );
        // Every compared case gets a line, so a silent one did not run.
        if (!found.length) {
          console.error(`OK ${name}`);
        } else {
          failed++;
          console.error(
            `DIFF ${name} (${found.length})\n  ${found.slice(0, 8).join("\n  ")}`,
          );
        }
      }
    } catch (error) {
      failed++;
      const { message, cause } = error as Error;
      console.error(`ERROR ${name}: ${message} ${cause ? String(cause) : ""}`);
    }
  }
}

/** Removes the one directory this process made, and nothing else. */
function removeSandbox(): void {
  const real = realpathSync(sandbox);
  if (
    dirname(real) === realpathSync(tmpdir()) &&
    basename(real).startsWith("neurolink-parity-")
  ) {
    rmSync(real, { recursive: true, force: true });
  }
}

await Promise.all(Array.from({ length: jobs }, worker));
removeSandbox();

if (!files.length) {
  console.error("no cases to run");
  process.exit(2);
}
if (!args.print) {
  const ran = ["TypeScript", "foreign server", "foreign runner"]
    .map((runtime) => {
      const count = files.filter(
        ({ entry }) => runtimeFor(entry) === runtime,
      ).length;
      return count ? `${count} on ${runtime}` : "";
    })
    .filter(Boolean);
  console.error(
    `${files.length} cases ran (${ran.join(", ")}), ${selected.length - files.length} skipped, ${failed} ${args.update ? "failed to record" : "differ"}`,
  );
  const defects = files.filter(({ knownDefect }) => knownDefect?.length);
  console.error(
    `${defects.length} of them record known defects of the TypeScript path (knownDefect)`,
  );
}
process.exit(failed ? 1 : 0);
