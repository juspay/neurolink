// Cases for the differential run. Each has a client request and the script the
// fake upstream follows. `model` is replaced by one unique to the case, which is
// how the upstream knows which script to play.
export const MODEL = "openai/gpt-oss-120b";

export const chunk = (delta, finish = null) => ({
  id: "up",
  object: "chat.completion.chunk",
  created: 1,
  model: "up-model",
  choices: [{ index: 0, delta, finish_reason: finish }],
});
export const usageChunk = {
  id: "up",
  choices: [],
  usage: {
    prompt_tokens: 9,
    completion_tokens: 4,
    total_tokens: 13,
    prompt_tokens_details: { cached_tokens: 3 },
    completion_tokens_details: { reasoning_tokens: 1 },
  },
};

export const ok = {
  chunks: [
    chunk({ role: "assistant", content: "Hel" }),
    chunk({ content: "lo" }),
    chunk({}, "stop"),
    usageChunk,
  ],
};
const saying = (text, finish = "stop") => ({
  chunks: [chunk({ content: text }), chunk({}, finish), usageChunk],
});
const long = {
  chunks: [
    ...Array.from({ length: 300 }, (_, i) => chunk({ content: `w${i} ` })),
    chunk({}, "stop"),
    usageChunk,
  ],
};
export const toolCall = (args, text) => ({
  chunks: [
    ...(text ? [chunk({ content: text })] : []),
    chunk({
      tool_calls: [
        {
          index: 0,
          id: "call_a",
          type: "function",
          function: { name: "get_weather", arguments: args.slice(0, 7) },
        },
      ],
    }),
    chunk({
      tool_calls: [{ index: 0, function: { arguments: args.slice(7) } }],
    }),
    chunk({}, "tool_calls"),
    usageChunk,
  ],
});
export const weather = {
  type: "function",
  function: {
    name: "get_weather",
    description: "Weather for a city",
    parameters: {
      type: "object",
      properties: {
        city: { type: "string" },
        days: { type: "integer" },
        tags: { type: "array", items: { type: "string" } },
      },
      required: ["city"],
    },
  },
};
export const schema = {
  type: "json_schema",
  json_schema: {
    name: "answer",
    schema: {
      type: "object",
      properties: { x: { type: "number" } },
      required: ["x"],
    },
  },
};

const user = (content) => ({ role: "user", content });
const system = (content) => ({ role: "system", content });
const assistant = (content, extra) => ({
  role: "assistant",
  content,
  ...extra,
});
const hi = [user("hi")];
const history = [system("be brief"), user("a"), assistant("b"), user("c")];
const called = assistant(null, {
  tool_calls: [
    {
      id: "c1",
      type: "function",
      function: { name: "get_weather", arguments: '{"city":"x"}' },
    },
  ],
});
const result = { role: "tool", tool_call_id: "c1", content: "sunny" };

const status = (code, headers, body) => ({
  status: code,
  headers,
  body: body ?? { error: { message: "nope", type: "some_error", code: "c" } },
});
/** Retry at once, so a case does not wait out the real backoff. */
const now = { "retry-after": "0" };

export const cases = [];
const add = (name, request, script, options = {}) =>
  cases.push({ name, request, script, provider: "groq", ...options });
/** The same case without and with streaming. */
const both = (name, request, script, options) => {
  add(name, request, script, options);
  add(`${name}, streamed`, { ...request, stream: true }, script, options);
};

both("plain", { messages: hi }, ok);
both("300-chunk reply", { messages: hi }, long);
both("reply cut into 7-byte pieces", { messages: hi }, { ...ok, pieces: 7 });
both("system and history", { messages: history }, ok);
both(
  "two system messages",
  { messages: [system("s1"), system(" s2 "), ...hi] },
  ok,
);
add("empty system message", { messages: [system(""), ...hi] }, ok);
add(
  "padded system with history",
  { messages: [system("  s  "), user(" a "), assistant("b"), user("\n q \n")] },
  ok,
);
add(
  "blank history turns",
  { messages: [system("   "), user("   "), assistant("  "), user("p")] },
  ok,
);
add(
  "history ending in the assistant",
  { messages: [user("a"), assistant("pre")] },
  ok,
);
add(
  "tool round trip",
  { messages: [user("w?"), called, result], tools: [weather] },
  ok,
);
add(
  "tool round trip then a question",
  { messages: [user("w?"), called, result, user("then")] },
  ok,
);
add(
  "assistant text with tool calls",
  {
    messages: [
      user("w?"),
      assistant("let me", { tool_calls: called.tool_calls }),
      result,
      user("go"),
    ],
  },
  ok,
);
add(
  "text parts",
  {
    messages: [
      user([
        { type: "text", text: "p1" },
        { type: "text", text: "p2" },
      ]),
    ],
  },
  ok,
);
add("temperature", { messages: hi, temperature: 0.2 }, ok);
add("temperature zero", { messages: hi, temperature: 0 }, ok);
add("top_p", { messages: hi, top_p: 0.55 }, ok);
add("temperature and top_p", { messages: hi, temperature: 2, top_p: 1 }, ok);
add(
  "sampling stripped for a model that rejects it",
  { messages: hi, temperature: 0.5, top_p: 0.5 },
  ok,
  { family: "claude-sonnet-5" },
);
add(
  "top_p dropped for an exclusive model",
  { messages: hi, temperature: 0.5, top_p: 0.5 },
  ok,
  { family: "claude-sonnet-4-6" },
);
add("max_tokens", { messages: hi, max_tokens: 17 }, ok);
add("max_completion_tokens", { messages: hi, max_completion_tokens: 33 }, ok);
add("stop string", { messages: hi, stop: "END" }, ok);
add("stop array", { messages: hi, stop: ["a", "b"] }, ok);
add(
  "null options",
  {
    messages: hi,
    temperature: null,
    max_tokens: null,
    stop: null,
    stream: null,
  },
  ok,
);
both("finish length", { messages: hi }, saying("abc", "length"));
add("finish content_filter", { messages: hi }, saying("a", "content_filter"));
add("finish function_call", { messages: hi }, saying("a", "function_call"));
add("finish unknown", { messages: hi }, saying("a", "eos"));
add(
  "finished by DONE alone",
  { messages: hi },
  { chunks: [chunk({ content: "a" })] },
);
add(
  "reasoning is not forwarded",
  { messages: hi, stream: true },
  {
    chunks: [
      chunk({ reasoning_content: "think" }),
      chunk({ content: "a" }),
      chunk({}, "stop"),
    ],
  },
);
add(
  "comments, CRLF and multi-line data",
  { messages: hi, stream: true },
  {
    raw: `: ping\r\n\r\ndata: {"choices":[{"delta":\r\ndata: {"content":"multi"}}]}\r\n\r\ndata: ${JSON.stringify(chunk({}, "stop"))}\r\n\r\ndata: [DONE]\r\n\r\n`,
  },
);

both("tools offered, text answer", { messages: hi, tools: [weather] }, ok);
add(
  "tool without description or parameters",
  { messages: hi, tools: [{ type: "function", function: { name: "f" } }] },
  ok,
);
add(
  "root schema without type",
  {
    messages: hi,
    tools: [
      {
        type: "function",
        function: {
          name: "f",
          parameters: { properties: { a: { type: "string" } } },
        },
      },
    ],
  },
  ok,
);
for (const choice of [
  "auto",
  "none",
  "required",
  { type: "function", function: { name: "get_weather" } },
]) {
  add(
    `tool_choice ${typeof choice === "string" ? choice : "named"}`,
    { messages: hi, tools: [weather], tool_choice: choice },
    ok,
  );
}
both(
  "tool call returned",
  { messages: hi, tools: [weather] },
  toolCall('{"city":"Paris","days":3}'),
);
both(
  "tool call after text",
  { messages: hi, tools: [weather] },
  toolCall('{"city":"Paris"}', "Checking."),
);

both(
  "JSON schema",
  { messages: hi, response_format: schema },
  saying('{"x":1}'),
);
both(
  "JSON schema, truncated reply",
  { messages: hi, response_format: schema },
  saying('{"x":', "length"),
);

for (const code of [400, 401, 403, 404, 408, 422]) {
  both(`upstream ${code}`, { messages: hi }, status(code));
}
both(
  "upstream 429 with retry-after",
  { messages: hi },
  status(429, { "retry-after": "1" }),
  { gaps: [1000, 1000] },
);
add("upstream 429 without retry-after", { messages: hi }, status(429), {
  gaps: [10000, 10000],
});
add("upstream 500 without retry-after", { messages: hi }, status(500), {
  gaps: [10000, 10000],
});
add(
  "upstream 503 without retry-after, streamed",
  { messages: hi, stream: true },
  status(503),
  { gaps: [10000, 10000] },
);
for (const code of [500, 502, 503]) {
  both(`upstream ${code}`, { messages: hi }, status(code, now));
}
add(
  "upstream 429 asking for 61 s",
  { messages: hi },
  status(429, { "retry-after": "61" }),
);
add(
  "upstream 503 asking for 2m, streamed",
  { messages: hi, stream: true },
  status(503, { "retry-after": "2m" }),
);
add(
  "rate-limit reset header",
  { messages: hi },
  status(429, { "x-ratelimit-reset": "100" }),
);
add(
  "rate-limit remaining zero",
  { messages: hi },
  status(429, { "x-ratelimit-remaining": "0" }),
  { gaps: [1000, 1000] },
);
add(
  "quota exhausted is not retried",
  { messages: hi },
  status(429, now, { error: { message: "q", type: "insufficient_quota" } }),
);
add(
  "error body that is not JSON",
  { messages: hi },
  status(503, now, "<html>"),
);
add("429 then success", { messages: hi }, (nth) =>
  nth === 0 ? status(429, now) : ok,
);
add(
  "500 twice then success, streamed",
  { messages: hi, stream: true },
  (nth) => (nth < 2 ? status(500, now) : ok),
);
add(
  "context overflow is re-fitted once",
  { messages: hi, max_tokens: 5000 },
  (nth) =>
    nth === 0
      ? status(
          400,
          {},
          {
            error: {
              message:
                "This model's maximum context length is 8192 tokens. However, your messages resulted in 4000 tokens.",
            },
          },
        )
      : ok,
);
add(
  "context overflow that cannot be re-fitted",
  { messages: hi },
  status(
    400,
    {},
    {
      error: {
        message:
          "This model's maximum context length is 10 tokens. However, your messages resulted in 40 tokens.",
      },
    },
  ),
);
both(
  "connection dropped before a reply",
  { messages: hi },
  { destroy: true },
  { gaps: [500, 1000, 2000] },
);

both(
  "stream cut mid-event",
  { messages: hi },
  { raw: `data: ${JSON.stringify(chunk({ content: "par" }))}\n\ndata: {"id` },
);
both(
  "stream ends with no finish",
  { messages: hi },
  { raw: `data: ${JSON.stringify(chunk({ content: "par" }))}\n\n` },
);
both(
  "connection reset mid-stream",
  { messages: hi },
  {
    raw: `data: ${JSON.stringify(chunk({ content: "par" }))}\n\n`,
    reset: true,
  },
);
both(
  "error frame mid-stream",
  { messages: hi },
  {
    chunks: [
      chunk({ content: "a" }),
      { error: { message: "mid", status: 429 } },
    ],
  },
);
both(
  "finish_reason error",
  { messages: hi },
  { chunks: [chunk({ content: "a" }, "error")] },
);
both(
  "event that is not JSON",
  { messages: hi },
  { raw: "data: {bad\n\ndata: [DONE]\n\n" },
);
both("empty reply", { messages: hi }, { chunks: [chunk({}, "stop")] });
both("blank reply", { messages: hi }, saying("  "));

both(
  "slow upstream, no reply",
  { messages: hi },
  { hang: true },
  { slow: true },
);
both(
  "slow upstream, stalls mid-stream",
  { messages: hi },
  { raw: `data: ${JSON.stringify(chunk({ content: "a" }))}\n\n`, idle: true },
  { slow: true },
);

add("missing messages", {}, ok);
add("empty messages", { messages: [] }, ok);
add("body that is not JSON", "{", ok);
add("max_tokens zero", { messages: hi, max_tokens: 0 }, ok);
add(
  "max_tokens zero, streamed",
  { messages: hi, max_tokens: 0, stream: true },
  ok,
);
add("fractional max_tokens", { messages: hi, max_tokens: 1.5 }, ok);
both("max_tokens above the limit", { messages: hi, max_tokens: 200000 }, ok);
both("temperature out of range", { messages: hi, temperature: 3 }, ok);
both("empty prompt", { messages: [user("  ")] }, ok);
add("system only", { messages: [system("s")] }, ok);

// Providers whose catalog entry changes the wire.
both("plain on deepseek", { messages: history }, ok, { provider: "deepseek" });
add("tools on deepseek", { messages: hi, tools: [weather] }, ok, {
  provider: "deepseek",
});
for (const provider of ["reka", "xiaomi-mimo", "morph", "naver-clova-studio"]) {
  both(
    `history and options on ${provider}`,
    { messages: history, temperature: 0.4, max_tokens: 21, stop: "z" },
    ok,
    { provider },
  );
}
add("x-api-key provider, upstream 401", { messages: hi }, status(401), {
  provider: "reka",
});
add(
  "required tool choice the endpoint rejects",
  { messages: hi, tools: [weather], tool_choice: "required" },
  ok,
  { provider: "naver-clova-studio" },
);
add(
  "unknown model family on deepseek, 429",
  { messages: hi },
  status(429, now),
  { provider: "deepseek" },
);
