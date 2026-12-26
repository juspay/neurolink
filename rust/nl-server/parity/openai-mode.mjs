/* global AbortController, AbortSignal, TextDecoder */
// The server's default mode, where it deliberately differs from the TypeScript
// route: real usage, tool calls returned, response_format forwarded, messages
// passed through, and everything else refused by name.
//
//   NL_SERVER_BIN=<binary> npx tsx rust/nl-server/parity/openai-mode.mjs
import assert from "node:assert/strict";
import {
  chunk,
  MODEL,
  ok,
  schema,
  toolCall,
  usageChunk,
  weather,
} from "./cases.mjs";
import { fakeUpstream, INBOUND, KEY, limited, startRust } from "./lib.mjs";

const CLIENT_KEY = INBOUND;
const scripts = new Map();
const upstream = await fakeUpstream((body) => scripts.get(body.model) ?? ok);
const servers = {};
for (const provider of ["groq", "deepseek", "xiaomi-mimo", "morph"]) {
  servers[provider] = await startRust(provider, upstream.url, {
    args: ["--retry-delay-ms", "0", "--upstream-timeout-ms", "2000"],
  });
}

let serial = 0;
async function run(request, script = ok, provider = "groq") {
  const model = `${MODEL}-${serial++}`;
  scripts.set(model, script);
  const response = await fetch(servers[provider].url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${CLIENT_KEY}`,
    },
    body: JSON.stringify({ model, ...request }),
    signal: AbortSignal.timeout(30_000),
  });
  const text = await response.text();
  const events = text
    .split("\n")
    .filter((l) => l.startsWith("data: "))
    .map((l) => l.slice(6));
  return {
    status: response.status,
    body: events.length ? undefined : JSON.parse(text),
    events: events.map((e) => (e === "[DONE]" ? e : JSON.parse(e))),
    sent: upstream.calls.filter((c) => c.body.model === model),
  };
}

const hi = [{ role: "user", content: "hi" }];
const tests = [];
const test = (name, body) => tests.push({ name, body });

test("usage is the upstream's own, numbers exact", async () => {
  const plain = await run({ messages: hi });
  assert.deepEqual(plain.body.usage, usageChunk.usage);
  const streamed = await run({
    messages: hi,
    stream: true,
    stream_options: { include_usage: true },
  });
  assert.deepEqual(streamed.events.at(-2).usage, usageChunk.usage);
  assert.deepEqual(streamed.events.at(-2).choices, []);
  const unasked = await run({ messages: hi, stream: true });
  assert.ok(unasked.events.slice(0, -1).every((e) => e.usage === undefined));
  assert.equal(streamed.events.at(-1), "[DONE]");
});

test("messages go upstream as sent, with no added system text", async () => {
  const messages = [
    { role: "system", content: "  s  " },
    { role: "user", content: "w?" },
    {
      role: "assistant",
      content: null,
      tool_calls: [
        {
          id: "c1",
          type: "function",
          function: { name: "get_weather", arguments: "{}" },
        },
      ],
    },
    { role: "tool", tool_call_id: "c1", content: "sunny" },
  ];
  const { sent, status } = await run({ messages, tools: [weather] });
  assert.equal(status, 200);
  assert.deepEqual(sent[0].body.messages, messages);
  assert.deepEqual(sent[0].body.tools, [weather]);
  assert.equal(sent[0].body.tool_choice, undefined);
});

test("a tool call is returned", async () => {
  const args = JSON.stringify({ city: "Paris", note: "x".repeat(250) });
  const { body, status } = await run(
    { messages: hi, tools: [weather] },
    toolCall(args),
  );
  assert.equal(status, 200);
  assert.equal(body.choices[0].finish_reason, "tool_calls");
  assert.equal(body.choices[0].message.content, null);
  assert.deepEqual(body.choices[0].message.tool_calls, [
    {
      id: "call_a",
      type: "function",
      function: { name: "get_weather", arguments: args },
    },
  ]);
});

test("a tool call is streamed in pieces that join up", async () => {
  const args = JSON.stringify({ city: "Paris", note: "é😀".repeat(150) });
  const { events } = await run(
    { messages: hi, tools: [weather], stream: true },
    { ...toolCall(args, "Checking."), pieces: 5 },
  );
  const deltas = events
    .slice(0, -1)
    .flatMap((e) => e.choices[0].delta.tool_calls ?? []);
  assert.equal(deltas[0].id, "call_a");
  assert.equal(deltas[0].function.name, "get_weather");
  assert.ok(deltas.length > 3);
  assert.equal(deltas.map((d) => d.function.arguments).join(""), args);
  assert.equal(events.at(-2).choices[0].finish_reason, "tool_calls");
});

test("response_format is forwarded", async () => {
  const { sent, body } = await run(
    { messages: hi, response_format: schema },
    { chunks: [chunk({ content: '{"x":1}' }), chunk({}, "stop")] },
  );
  assert.deepEqual(sent[0].body.response_format, schema);
  assert.equal(body.choices[0].message.content, '{"x":1}');
});

test("a truncated JSON reply says length", async () => {
  const { body } = await run(
    { messages: hi, response_format: schema },
    { chunks: [chunk({ content: '{"x":' }), chunk({}, "length")] },
  );
  assert.equal(body.choices[0].finish_reason, "length");
  assert.equal(body.choices[0].message.content, '{"x":');
});

test("deepseek gets json_object and the word JSON", async () => {
  const { sent } = await run(
    { messages: hi, response_format: schema },
    ok,
    "deepseek",
  );
  assert.deepEqual(sent[0].body.response_format, { type: "json_object" });
  assert.equal(sent[0].body.messages[0].role, "system");
  assert.match(sent[0].body.messages[0].content, /JSON/);
});

test("content_filter is kept", async () => {
  const { body } = await run(
    { messages: hi },
    { chunks: [chunk({ content: "a" }, "content_filter")] },
  );
  assert.equal(body.choices[0].finish_reason, "content_filter");
});

test("a catalog entry's budget field and stream options apply", async () => {
  const { sent } = await run(
    { messages: hi, max_tokens: 9 },
    ok,
    "xiaomi-mimo",
  );
  assert.equal(sent[0].body.max_completion_tokens, 9);
  assert.equal(sent[0].body.max_tokens, undefined);
  assert.equal(sent[0].body.stream_options, undefined);
});

test("a string-only endpoint gets string content", async () => {
  const messages = [
    {
      role: "user",
      content: [
        { type: "text", text: "a" },
        { type: "text", text: "b" },
      ],
    },
    { role: "assistant", content: null },
  ];
  const { sent } = await run({ messages }, ok, "morph");
  assert.deepEqual(
    sent[0].body.messages.map((m) => m.content),
    ["ab", ""],
  );
});

const refused = {
  "an unknown field": { messages: hi, seed: 1 },
  "n above one": { messages: hi, n: 2 },
  "stream_options without a stream": {
    messages: hi,
    stream_options: { include_usage: true },
  },
  "an image part": {
    messages: [
      {
        role: "user",
        content: [{ type: "image_url", image_url: { url: "data:," } }],
      },
    ],
  },
  "a developer message": {
    messages: [{ role: "developer", content: "x" }],
  },
  "an unknown message field": {
    messages: [{ role: "user", content: "x", name: "n" }],
  },
  "a temperature out of range": { messages: hi, temperature: 3 },
  "tools with a schema on groq": {
    messages: hi,
    tools: [weather],
    response_format: schema,
  },
  "a tool choice that names no offered tool": {
    messages: hi,
    tools: [weather],
    tool_choice: { type: "function", function: { name: "nope" } },
  },
  "a tool type other than function": {
    messages: hi,
    tools: [{ type: "retrieval" }],
  },
};
for (const [name, request] of Object.entries(refused)) {
  test(`refuses ${name}`, async () => {
    const { status, body, sent } = await run(request);
    assert.equal(status, 400);
    assert.equal(body.error.type, "invalid_request_error");
    assert.equal(sent.length, 0);
  });
}

test("refuses tools for a provider without them", async () => {
  const { status, sent } = await run(
    { messages: hi, tools: [weather] },
    ok,
    "xiaomi-mimo",
  );
  assert.equal(status, 400);
  assert.equal(sent.length, 0);
});

test("the injected retry delay keeps a 500 quick", async () => {
  const started = Date.now();
  const { status, sent } = await run(
    { messages: hi },
    { status: 500, body: {} },
  );
  assert.equal(status, 500);
  assert.equal(sent.length, 3);
  assert.ok(Date.now() - started < 8000);
});

test("a hanging upstream times out with 504", async () => {
  const { status } = await run({ messages: hi }, { hang: true });
  assert.equal(status, 504);
});

test("a caller that leaves closes the upstream request", async () => {
  const model = `${MODEL}-leaver`;
  const slow = await fakeUpstream(() => ({
    raw: `data: ${JSON.stringify(chunk({ content: "a" }))}\n\n`,
    idle: true,
  }));
  const server = await startRust("groq", slow.url);
  try {
    const abort = new AbortController();
    const response = await fetch(server.url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${CLIENT_KEY}`,
      },
      body: JSON.stringify({ model, messages: hi, stream: true }),
      signal: abort.signal,
    });
    assert.equal(response.status, 200);
    const reader = response.body.getReader();
    // The role chunk, then the first text, which proves the upstream is open.
    let seen = "";
    while (!seen.includes('"content":"a"')) {
      const { done, value } = await reader.read();
      assert.ok(!done, "the stream ended before any text");
      seen += new TextDecoder().decode(value);
    }
    assert.equal(await slow.connections(), 1);
    abort.abort();
    const started = Date.now();
    while ((await slow.connections()) > 0 && Date.now() - started < 5000) {
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.equal(await slow.connections(), 0);
  } finally {
    server.stop();
    slow.close();
  }
});

test("no key is logged, and the caller's key is not sent upstream", async () => {
  for (const server of Object.values(servers)) {
    assert.ok(!server.log().includes(KEY));
    assert.ok(!server.log().includes(CLIENT_KEY));
  }
  assert.ok(
    upstream.calls.every(
      (c) => !JSON.stringify(c.headers).includes(CLIENT_KEY),
    ),
  );
});

let failed = 0;
for (const { name, body } of tests) {
  try {
    await limited(60_000, "the check", body);
    console.log(`ok    ${name}`);
  } catch (error) {
    failed += 1;
    console.log(`FAIL  ${name}\n      ${error.message.split("\n")[0]}`);
  }
}
for (const server of Object.values(servers)) {
  server.stop();
}
upstream.close();
console.log(`${tests.length - failed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
