// The official `openai` client against the default mode: it must read every
// reply, and every object received must type-check against the client's own
// ChatCompletion and ChatCompletionChunk types (tsc, excess keys included).
//
//   NL_SERVER_BIN=<binary> npx tsx rust/nl-server/parity/openai-client.mjs
//     [--control]   the Rust server in --ts-compat mode, which must fail
//
// The client is the copy installed under node_modules (a dependency of a
// dependency); OPENAI_PACKAGE_DIR points at another one.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import {
  chunk,
  MODEL,
  ok,
  schema,
  toolCall,
  usageChunk,
  weather,
} from "./cases.mjs";
import { fakeUpstream, here, INBOUND, limited, startRust } from "./lib.mjs";

const root = path.resolve(here, "../../..");
function packageDir() {
  if (process.env.OPENAI_PACKAGE_DIR) {
    return path.resolve(process.env.OPENAI_PACKAGE_DIR);
  }
  const store = path.join(root, "node_modules/.pnpm");
  const found = readdirSync(store).find((name) => name.startsWith("openai@"));
  assert.ok(found, "no openai package installed; set OPENAI_PACKAGE_DIR");
  return path.join(store, found, "node_modules/openai");
}
const openaiDir = packageDir();
const { default: OpenAI } = await import(
  pathToFileURL(path.join(openaiDir, "index.mjs")).href
);

let script = ok;
const upstream = await fakeUpstream(() => script);
const server = await startRust("groq", upstream.url, {
  args: [
    "--retry-delay-ms",
    "0",
    ...(process.argv.includes("--control") ? ["--ts-compat"] : []),
  ],
});
const client = new OpenAI({
  apiKey: INBOUND,
  baseURL: server.url.replace(/\/chat\/completions$/, ""),
  maxRetries: 0,
  timeout: 30_000,
});

const completions = [];
const chunks = [];
const request = {
  model: MODEL,
  messages: [{ role: "user", content: "hi" }],
};
const args = '{"city":"Paris","days":3}';
const json = {
  chunks: [chunk({ content: '{"x":1}' }), chunk({}, "stop"), usageChunk],
};

async function create(body) {
  const reply = await client.chat.completions.create(body);
  completions.push(reply);
  return reply;
}
/** Streams through the client's own accumulator, keeping the raw chunks. */
async function streamed(body) {
  const stream = client.chat.completions.stream({
    ...body,
    stream_options: { include_usage: true },
  });
  stream.on("chunk", (c) => chunks.push(structuredClone(c)));
  return stream.finalChatCompletion();
}

const tests = [];
const test = (name, reply, body) => tests.push({ name, reply, body });

test("plain reply", ok, async () => {
  const reply = await create(request);
  assert.equal(reply.choices[0].message.content, "Hello");
  assert.equal(reply.choices[0].finish_reason, "stop");
  assert.equal(reply.usage.total_tokens, 13);
});

test("streamed reply", ok, async () => {
  const reply = await streamed(request);
  assert.equal(reply.choices[0].message.content, "Hello");
  assert.equal(reply.choices[0].finish_reason, "stop");
  assert.equal(reply.usage.total_tokens, 13);
});

test("tool call", toolCall(args), async () => {
  const reply = await create({ ...request, tools: [weather] });
  const [call] = reply.choices[0].message.tool_calls;
  assert.equal(call.function.name, "get_weather");
  assert.equal(call.function.arguments, args);
  assert.equal(reply.choices[0].finish_reason, "tool_calls");
});

test("streamed tool call", toolCall(args, "Checking."), async () => {
  const reply = await streamed({ ...request, tools: [weather] });
  const [call] = reply.choices[0].message.tool_calls;
  assert.equal(call.id, "call_a");
  assert.equal(call.function.arguments, args);
  assert.equal(reply.choices[0].message.content, "Checking.");
  assert.equal(reply.choices[0].finish_reason, "tool_calls");
});

test("json_schema", json, async () => {
  const reply = await client.chat.completions.parse({
    ...request,
    response_format: schema,
  });
  completions.push(reply);
  assert.deepEqual(reply.choices[0].message.parsed, { x: 1 });
});

test("streamed json_schema", json, async () => {
  const reply = await streamed({ ...request, response_format: schema });
  assert.equal(reply.choices[0].message.content, '{"x":1}');
});

test("upstream 429", { status: 429, body: {} }, async () => {
  await assert.rejects(
    create(request),
    (e) => e instanceof OpenAI.RateLimitError,
  );
});

test("refused field", ok, async () => {
  await assert.rejects(
    create({ ...request, seed: 1 }),
    (e) => e instanceof OpenAI.BadRequestError && /seed/.test(e.message),
  );
});

/** Type-checks what was received against the client's published types. */
function typeCheck(received) {
  const dir = mkdtempSync(path.join(tmpdir(), "nl-types-"));
  const types = path.join(openaiDir, "resources/chat/completions/completions");
  const declare = (list, type, prefix) =>
    list
      .map((value, i) => {
        // `parse()` adds `parsed` on the client's side.
        const text = JSON.stringify(value, (key, v) =>
          key === "parsed" ? undefined : v,
        );
        return `export const ${prefix}${i}: ${type} = ${text};`;
      })
      .join("\n");
  writeFileSync(
    path.join(dir, "received.ts"),
    [
      `import type { ChatCompletion, ChatCompletionChunk } from ${JSON.stringify(types)};`,
      declare(received, "ChatCompletion", "completion"),
      declare(chunks, "ChatCompletionChunk", "chunk"),
    ].join("\n"),
  );
  writeFileSync(
    path.join(dir, "tsconfig.json"),
    JSON.stringify({
      compilerOptions: {
        strict: true,
        noEmit: true,
        skipLibCheck: true,
        module: "nodenext",
        target: "esnext",
        types: [],
      },
      files: ["received.ts"],
    }),
  );
  const tsc = spawnSync(
    process.execPath,
    [path.join(root, "node_modules/typescript/bin/tsc"), "-p", dir],
    { encoding: "utf8", timeout: 120_000 },
  );
  assert.equal(tsc.status, 0, tsc.stdout.split("\n").slice(0, 3).join(" | "));
}
test("every object received matches the client's types", ok, async () => {
  assert.ok(completions.length >= 3 && chunks.length >= 10);
  typeCheck(completions);
  // The check has to be able to fail: a reply without a required field.
  const broken = structuredClone(completions[0]);
  delete broken.choices[0].message.refusal;
  assert.throws(() => typeCheck([broken]));
});

let failed = 0;
for (const { name, reply, body } of tests) {
  script = reply;
  try {
    // The last check runs the type checker twice.
    await limited(300_000, "the check", body);
    console.log(`ok    ${name}`);
  } catch (error) {
    failed += 1;
    console.log(`FAIL  ${name}\n      ${error.message.slice(0, 300)}`);
  }
}
server.stop();
upstream.close();
console.log(
  `${tests.length - failed} passed, ${failed} failed (${completions.length} completions and ${chunks.length} chunks type-checked)`,
);
process.exit(failed ? 1 : 0);
