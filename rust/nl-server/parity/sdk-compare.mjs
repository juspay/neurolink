// The default mode against the SDK: the same upstream replies go to
// generate() and stream() from the built dist and to the Rust server, and the
// results (text, usage numbers, finish reason, tool calls) must agree.
// stream() returns no tool calls (a defect listed in the README), so tool calls
// are checked against generate() only.
//
//   NL_SERVER_BIN=<binary> npx tsx rust/nl-server/parity/sdk-compare.mjs
//     [--control]   the Rust server in --ts-compat mode, which must fail
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { schema, weather } from "./cases.mjs";
import { cleanEnv, INBOUND, limited, startRust } from "./lib.mjs";

// The SDK runs in this process, so the process gets a clean environment and an
// empty directory: no key or setting from the caller's shell reaches it.
if (!process.env.PARITY_CHILD) {
  const home = mkdtempSync(path.join(tmpdir(), "nl-sdk-"));
  const child = spawnSync(
    process.execPath,
    [fileURLToPath(import.meta.url), ...process.argv.slice(2)],
    {
      cwd: home,
      stdio: "inherit",
      timeout: 600_000,
      env: {
        ...cleanEnv("groq", "", home),
        PARITY_CHILD: "1",
        NL_SERVER_BIN: path.resolve(process.env.NL_SERVER_BIN),
      },
    },
  );
  process.exit(child.status ?? 1);
}

const MODEL = "openai/gpt-oss-120b";
const usage = {
  prompt_tokens: 9,
  completion_tokens: 4,
  total_tokens: 13,
  prompt_tokens_details: { cached_tokens: 3 },
  completion_tokens_details: { reasoning_tokens: 1 },
};
const call = (id, args) => ({
  id,
  type: "function",
  function: { name: "get_weather", arguments: args },
});

/** What the upstream says in each case, in both of its wire forms. */
const replies = [
  { name: "plain text", text: "Hello", finish: "stop" },
  { name: "cut by length", text: "ab", finish: "length" },
  { name: "content filter", text: "ab", finish: "content_filter" },
  {
    name: "tool call",
    calls: [call("call_a", '{"city":"Paris"}')],
    finish: "tool_calls",
    tools: true,
  },
  {
    name: "text and two tool calls",
    text: "Checking.",
    calls: [
      call("call_a", '{"city":"Paris"}'),
      call("call_b", '{"city":"Pune","days":2}'),
    ],
    finish: "tool_calls",
    tools: true,
  },
  { name: "JSON schema", text: '{"x":1}', finish: "stop", json: true },
  {
    name: "JSON schema, truncated",
    text: '{"x":1',
    finish: "length",
    json: true,
  },
];

let reply;
const upstream = http.createServer((req, res) => {
  const pieces = [];
  req.on("data", (d) => pieces.push(d));
  req.on("end", () => {
    const body = JSON.parse(Buffer.concat(pieces).toString("utf8"));
    const base = { id: "up", created: 1, model: "up-model" };
    if (!body.stream) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          ...base,
          object: "chat.completion",
          choices: [
            {
              index: 0,
              message: {
                role: "assistant",
                content: reply.text ?? null,
                ...(reply.calls ? { tool_calls: reply.calls } : {}),
              },
              finish_reason: reply.finish,
            },
          ],
          usage,
        }),
      );
      return;
    }
    const chunk = (delta, finish = null) => ({
      ...base,
      choices: [{ index: 0, delta, finish_reason: finish }],
    });
    const chunks = [
      ...(reply.text ? [chunk({ content: reply.text })] : []),
      ...(reply.calls ?? []).flatMap((c, index) => {
        const args = c.function.arguments;
        return [
          chunk({
            tool_calls: [
              {
                index,
                ...c,
                function: {
                  ...c.function,
                  arguments: args.slice(0, 5),
                },
              },
            ],
          }),
          chunk({
            tool_calls: [{ index, function: { arguments: args.slice(5) } }],
          }),
        ];
      }),
      chunk({}, reply.finish),
      { ...base, choices: [], usage },
    ];
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end(
      chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join("") +
        "data: [DONE]\n\n",
    );
  });
});
await new Promise((r) => upstream.listen(0, "127.0.0.1", r));
const url = `http://127.0.0.1:${upstream.address().port}/v1`;
process.env.GROQ_BASE_URL = url;

const { NeuroLink, jsonSchema, tool } = await import("../../../dist/index.js");
const neurolink = new NeuroLink();
const rust = await startRust("groq", url, {
  args: process.argv.includes("--control") ? ["--ts-compat"] : [],
});

/** The SDK's result in the terms of the OpenAI response. */
function sdkView(result, text, counted) {
  return {
    text,
    finish: result.finishReason.replaceAll("-", "_"),
    usage: {
      prompt:
        counted.input +
        (counted.cacheReadTokens ?? 0) +
        (counted.cacheCreationTokens ?? 0),
      completion: counted.output,
      total: counted.total,
      cached: counted.cacheReadTokens,
      reasoning: counted.reasoning,
    },
  };
}

const usageView = (u) => ({
  prompt: u?.prompt_tokens,
  completion: u?.completion_tokens,
  total: u?.total_tokens,
  cached: u?.prompt_tokens_details?.cached_tokens,
  reasoning: u?.completion_tokens_details?.reasoning_tokens,
});

const callView = (c) => ({
  id: c.id,
  name: c.function.name,
  args: JSON.parse(c.function.arguments),
});

async function ask(testCase, stream) {
  const response = await fetch(rust.url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${INBOUND}`,
    },
    body: JSON.stringify({
      model: MODEL,
      messages: [{ role: "user", content: "hi" }],
      ...(testCase.tools ? { tools: [weather] } : {}),
      ...(testCase.json ? { response_format: schema } : {}),
      ...(stream
        ? { stream: true, stream_options: { include_usage: true } }
        : {}),
    }),
  });
  const text = await response.text();
  assert.equal(response.status, 200, "the Rust server did not answer 200");
  if (!stream) {
    const body = JSON.parse(text);
    const choice = body.choices[0];
    return {
      text: choice.message.content ?? "",
      finish: choice.finish_reason,
      usage: usageView(body.usage),
      calls: (choice.message.tool_calls ?? []).map(callView),
    };
  }
  const out = { text: "", finish: null, usage: usageView(), calls: [] };
  const calls = [];
  for (const line of text.split("\n")) {
    if (!line.startsWith("data: ") || line === "data: [DONE]") {
      continue;
    }
    const chunk = JSON.parse(line.slice(6));
    if (chunk.usage) {
      out.usage = usageView(chunk.usage);
    }
    const choice = chunk.choices[0];
    out.text += choice?.delta.content ?? "";
    out.finish = choice?.finish_reason ?? out.finish;
    for (const piece of choice?.delta.tool_calls ?? []) {
      calls[piece.index] ??= { id: piece.id, function: { arguments: "" } };
      calls[piece.index].function.name ??= piece.function.name;
      calls[piece.index].function.arguments += piece.function.arguments;
    }
  }
  out.calls = calls.map(callView);
  return out;
}

const tools = {
  get_weather: tool({
    description: weather.function.description,
    inputSchema: jsonSchema(weather.function.parameters),
  }),
};

let failed = 0;
for (const testCase of replies) {
  reply = testCase;
  const options = {
    input: { text: "hi" },
    provider: "groq",
    model: MODEL,
    maxSteps: 1,
    disableInternalFallback: true,
    skipToolPromptInjection: true,
    ...(testCase.tools
      ? { tools, toolFilter: ["get_weather"] }
      : { disableTools: true }),
  };
  try {
    await limited(60_000, "the case", async () => {
      const generated = await neurolink.generate({
        ...options,
        ...(testCase.json
          ? { schema: jsonSchema(schema.json_schema.schema) }
          : {}),
      });
      const fromGenerate = {
        // With a schema, generate() may repair cut-off JSON; the upstream text
        // is what both must carry, so compare the text only when it was whole.
        ...sdkView(generated, generated.content, generated.usage),
        calls: (generated.toolCalls ?? []).map((c) => ({
          id: c.toolCallId,
          name: c.toolName,
          args: c.args,
        })),
      };
      const streamed = await neurolink.stream(options);
      let text = "";
      for await (const piece of streamed.stream) {
        text += piece.content ?? "";
      }
      const analytics = await streamed.analytics;
      const fromStream = sdkView(streamed, text, analytics.tokenUsage);

      for (const stream of [false, true]) {
        const got = await ask(testCase, stream);
        const label = stream ? "streamed" : "not streamed";
        const { calls, ...rest } = got;
        assert.deepEqual(rest, fromStream, `${label} differs from stream()`);
        if (testCase.json) {
          assert.equal(got.text, testCase.text);
          assert.deepEqual(
            [rest.finish, rest.usage],
            [fromGenerate.finish, fromGenerate.usage],
            `${label} differs from generate()`,
          );
          if (testCase.finish === "stop") {
            assert.deepEqual(
              JSON.parse(got.text),
              JSON.parse(fromGenerate.text),
            );
          }
        } else {
          assert.deepEqual(
            { ...rest, calls },
            fromGenerate,
            `${label} differs from generate()`,
          );
        }
      }
    });
    console.log(`ok    ${testCase.name}`);
  } catch (error) {
    failed += 1;
    console.log(
      `FAIL  ${testCase.name}\n      ${error.message.split("\n")[0]}`,
    );
  }
}
rust.stop();
upstream.close();
console.log(`${replies.length - failed} agree, ${failed} differ`);
process.exit(failed ? 1 : 0);
