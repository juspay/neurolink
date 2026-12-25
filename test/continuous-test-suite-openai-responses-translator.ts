#!/usr/bin/env tsx
/**
 * Continuous Test Suite — OpenAI Responses API translator
 * Run: npx tsx test/continuous-test-suite-openai-responses-translator.ts
 *
 * DETERMINISM EXCEPTION (rule 15): this suite imports the translator from
 * src/. It is a pure table from the Chat Completions request the engine builds
 * to the documented /v1/responses shapes and back, and its edge cases are
 * replies a live model cannot be made to produce on demand. Fixtures follow
 * developers.openai.com/api/reference/resources/responses. Everything is taken
 * from src/; nothing is imported from dist/.
 */

import { isDeepStrictEqual } from "node:util";

import {
  parseResponsesStream,
  readResponsesReply,
  toResponsesRequest,
  withResponsesTurn,
} from "../src/lib/providers/openaiResponsesTranslator.js";
import type {
  OpenAICompatChatRequest,
  OpenAIResponsesReply,
  OpenAIResponsesTurn,
} from "../src/lib/types/index.js";
import { defineSuite, assert } from "./helpers/harness.js";

const { test, runSuite, section } = defineSuite("OpenAI Responses translator", {
  offline: true,
});

function same(actual: unknown, expected: unknown, what: string): void {
  assert(
    isDeepStrictEqual(actual, expected),
    `${what}: got ${JSON.stringify(actual)}, expected ${JSON.stringify(expected)}`,
  );
}

const PARAMETERS = {
  type: "object" as const,
  properties: { city: { type: "string" as const } },
};

const REASONING = {
  type: "reasoning" as const,
  id: "rs_1",
  summary: [],
  encrypted_content: "opaque",
};

const call = (id: string, name: string, args: string) => ({
  type: "function_call" as const,
  id: `fc_${id}`,
  call_id: id,
  name,
  arguments: args,
  status: "completed",
});

const message = (text: string) => ({
  type: "message" as const,
  id: "msg_1",
  role: "assistant",
  status: "completed",
  content: [{ type: "output_text", text, annotations: [] }],
});

const USAGE = {
  input_tokens: 100,
  input_tokens_details: { cached_tokens: 40, cache_write_tokens: 0 },
  output_tokens: 30,
  output_tokens_details: { reasoning_tokens: 20 },
  total_tokens: 130,
};

const CHAT_USAGE = {
  prompt_tokens: 100,
  completion_tokens: 30,
  total_tokens: 130,
  prompt_tokens_details: { cached_tokens: 40 },
  completion_tokens_details: { reasoning_tokens: 20 },
};

const frame = (event: { type: string } & Record<string, unknown>): string =>
  `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`;

function sse(frames: string[], chunkSize = 7): ReadableStream<Uint8Array> {
  const bytes = new TextEncoder().encode(frames.join(""));
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (let at = 0; at < bytes.length; at += chunkSize) {
        controller.enqueue(bytes.slice(at, at + chunkSize));
      }
      controller.close();
    },
  });
}

async function failureOf(run: () => unknown): Promise<Error> {
  try {
    await run();
  } catch (error) {
    return error as Error;
  }
  throw new Error("expected a failure");
}

void runSuite(async () => {
  section("request");

  await test("messages, tool exchange and tools take the Responses shapes", () => {
    const { body, droppedFields } = toResponsesRequest({
      model: "gpt-6-astra",
      messages: [
        { role: "system", content: "Be brief." },
        {
          role: "user",
          content: [
            { type: "text", text: "Weather here?" },
            {
              type: "image_url",
              image_url: { url: "data:image/png;base64,AA==", detail: "low" },
            },
          ],
        },
        {
          role: "assistant",
          content: null,
          tool_calls: [
            {
              id: "call_1",
              type: "function",
              function: { name: "weather", arguments: '{"city":"Pune"}' },
            },
          ],
        },
        { role: "tool", tool_call_id: "call_1", content: '{"c":24}' },
        { role: "assistant", content: [{ type: "text", text: "24 C." }] },
        { role: "user", content: "Thanks" },
      ],
      tools: [
        {
          type: "function",
          function: {
            name: "weather",
            description: "Current weather",
            parameters: PARAMETERS,
          },
        },
      ],
      tool_choice: { type: "function", function: { name: "weather" } },
    });
    same(droppedFields, [], "dropped fields");
    same(
      body,
      {
        model: "gpt-6-astra",
        input: [
          { role: "system", content: "Be brief." },
          {
            role: "user",
            content: [
              { type: "input_text", text: "Weather here?" },
              {
                type: "input_image",
                image_url: "data:image/png;base64,AA==",
                detail: "low",
              },
            ],
          },
          {
            type: "function_call",
            call_id: "call_1",
            name: "weather",
            arguments: '{"city":"Pune"}',
          },
          {
            type: "function_call_output",
            call_id: "call_1",
            output: '{"c":24}',
          },
          { role: "assistant", content: "24 C." },
          { role: "user", content: "Thanks" },
        ],
        store: false,
        include: ["reasoning.encrypted_content"],
        // Responses would otherwise try strict mode and rewrite the schema.
        tools: [
          {
            type: "function",
            name: "weather",
            description: "Current weather",
            parameters: PARAMETERS,
            strict: false,
          },
        ],
        tool_choice: { type: "function", name: "weather" },
      },
      "request body",
    );
  });

  await test("settings move to their Responses names", () => {
    const { body } = toResponsesRequest({
      model: "gpt-6-astra",
      messages: [{ role: "user", content: "hi" }],
      stream: true,
      stream_options: { include_usage: true },
      max_completion_tokens: 500,
      temperature: 0.2,
      top_p: 0.9,
      parallel_tool_calls: false,
      reasoning_effort: "low",
      user: "u-1",
      tool_choice: "required",
      response_format: {
        type: "json_schema",
        json_schema: { name: "answer", schema: PARAMETERS },
      },
    });
    same(
      body,
      {
        model: "gpt-6-astra",
        input: [{ role: "user", content: "hi" }],
        store: false,
        include: ["reasoning.encrypted_content"],
        stream: true,
        tool_choice: "required",
        parallel_tool_calls: false,
        max_output_tokens: 500,
        temperature: 0.2,
        top_p: 0.9,
        text: {
          format: {
            type: "json_schema",
            name: "answer",
            schema: PARAMETERS,
            strict: false,
          },
        },
        reasoning: { effort: "low" },
        user: "u-1",
      },
      "request body",
    );
  });

  await test("max_tokens maps too, and is raised to the API's minimum of 16", () => {
    const budget = (max_tokens: number) =>
      toResponsesRequest({
        model: "gpt-6-astra",
        messages: [],
        max_tokens,
      }).body.max_output_tokens;
    same(budget(64), 64, "max_output_tokens");
    same(budget(5), 16, "max_output_tokens below the minimum");
  });

  await test("json_object maps to text.format", () => {
    const { body } = toResponsesRequest({
      model: "gpt-6-astra",
      messages: [],
      response_format: { type: "json_object" },
    });
    same(body.text, { format: { type: "json_object" } }, "text");
  });

  await test("fields with no place in Responses are left out and named", () => {
    const chat: OpenAICompatChatRequest & Record<string, unknown> = {
      model: "gpt-6-astra",
      messages: [],
      stop: ["END"],
      seed: 7,
      presence_penalty: 0.1,
      frequency_penalty: 0.2,
      top_k: 3,
      temperature: undefined,
    };
    const { body, droppedFields } = toResponsesRequest(chat);
    same(
      droppedFields,
      ["stop", "seed", "presence_penalty", "frequency_penalty", "top_k"],
      "dropped fields",
    );
    same(
      Object.keys(body).sort(),
      ["include", "input", "model", "store"],
      "body keys",
    );
  });

  const asCall = (call_id: string) => ({
    type: "function_call" as const,
    call_id,
    name: "weather",
    arguments: "{}",
  });
  const replayed = (
    turn: OpenAIResponsesTurn | undefined,
    content: string | null,
    callIds: string[],
  ) => {
    if (turn === undefined) {
      throw new Error("no turn was carried");
    }
    const assistant = withResponsesTurn(
      {
        role: "assistant",
        content,
        ...(callIds.length > 0
          ? {
              tool_calls: callIds.map((id) => ({
                id,
                type: "function" as const,
                function: { name: "weather", arguments: "{}" },
              })),
            }
          : {}),
      },
      turn,
    );
    assert(
      !JSON.stringify(assistant).includes("opaque"),
      "the carried turn must not reach a Chat Completions body",
    );
    return toResponsesRequest({
      model: "gpt-6-astra",
      // The engine copies messages between steps.
      messages: [{ ...assistant }],
    }).body.input;
  };
  const reasoningNamed = (id: string) => ({ ...REASONING, id });
  const phased = (text: string, phase: "commentary" | "final_answer") => ({
    ...message(text),
    phase,
  });
  const turnOf = (output: unknown[], status = "completed") =>
    readResponsesReply({ status, output } as OpenAIResponsesReply)
      .responsesTurn;

  await test("a replayed turn keeps the output's order", () => {
    same(
      replayed(
        turnOf([
          call("call_1", "weather", "{}"),
          REASONING,
          message("Checking."),
        ]),
        "Checking.",
        ["call_1"],
      ),
      [
        asCall("call_1"),
        REASONING,
        { role: "assistant", content: "Checking." },
      ],
      "input",
    );
  });

  await test("each message keeps its own text and phase", () => {
    same(
      replayed(
        turnOf([
          phased("Checking.", "commentary"),
          reasoningNamed("rs_2"),
          phased("Done.", "final_answer"),
        ]),
        "Checking.Done.",
        [],
      ),
      [
        { role: "assistant", content: "Checking.", phase: "commentary" },
        reasoningNamed("rs_2"),
        { role: "assistant", content: "Done.", phase: "final_answer" },
      ],
      "input",
    );
  });

  await test("two messages without a phase stay two messages", () => {
    same(
      replayed(turnOf([message("One."), message("Two.")]), "One.Two.", []),
      [
        { role: "assistant", content: "One." },
        { role: "assistant", content: "Two." },
      ],
      "input",
    );
  });

  await test("an edited turn of two messages takes the last one's place and phase", () => {
    const turn = turnOf([
      reasoningNamed("rs_1"),
      phased("Secret.", "commentary"),
      call("call_1", "weather", "{}"),
      phased("Done.", "final_answer"),
    ]);
    same(
      replayed(turn, "Redacted.", ["call_1"]),
      [
        // The message it preceded was folded into the last one, so the
        // reasoning stays ahead of the next item that goes out.
        reasoningNamed("rs_1"),
        asCall("call_1"),
        { role: "assistant", content: "Redacted.", phase: "final_answer" },
      ],
      "input",
    );
  });

  await test("reasoning with nothing after it is carried too", () => {
    same(
      replayed(turnOf([REASONING], "incomplete"), null, []),
      [REASONING],
      "reasoning-only turn",
    );
    same(
      replayed(turnOf([call("call_1", "weather", "{}"), REASONING]), null, [
        "call_1",
      ]),
      [asCall("call_1"), REASONING],
      "reasoning after the last call",
    );
  });

  await test("edited text and calls replace what the model sent", () => {
    const turn = turnOf([
      reasoningNamed("rs_1"),
      phased("Secret.", "commentary"),
      reasoningNamed("rs_2"),
      call("removed", "weather", "{}"),
      reasoningNamed("rs_3"),
      call("call_2", "weather", "{}"),
    ]);
    same(
      replayed(turn, "Redacted.", ["call_2", "added"]),
      [
        reasoningNamed("rs_1"),
        { role: "assistant", content: "Redacted.", phase: "commentary" },
        // rs_2 went with the call it preceded.
        reasoningNamed("rs_3"),
        asCall("call_2"),
        asCall("added"),
      ],
      "input",
    );
    same(
      replayed(turn, null, ["call_2"]),
      [reasoningNamed("rs_3"), asCall("call_2")],
      "input with the text removed",
    );
  });

  section("JSON reply");

  await test("text, tool calls, reasoning, usage and ids are read", () => {
    const result = readResponsesReply({
      id: "resp_1",
      model: "gpt-6-astra-2026-09-01",
      status: "completed",
      output: [
        {
          ...REASONING,
          summary: [
            { type: "summary_text", text: "Plan." },
            { type: "summary_text", text: "Act." },
          ],
        },
        message("Checking."),
        call("call_1", "weather", '{"city":"Pune"}'),
      ],
      usage: USAGE,
    } as OpenAIResponsesReply);
    same(result.text, "Checking.", "text");
    same(result.reasoning, "Plan.\n\nAct.", "reasoning");
    same(
      [...result.toolCalls],
      [[2, { id: "call_1", name: "weather", argsBuffered: '{"city":"Pune"}' }]],
      "tool calls",
    );
    same(result.finishReason, "tool_calls", "finish reason");
    same(result.usage, CHAT_USAGE, "usage");
    same(
      [result.id, result.model],
      ["resp_1", "gpt-6-astra-2026-09-01"],
      "ids",
    );
    same(
      result.responsesTurn?.items.map((entry) => entry.type),
      ["reasoning", "message", "function_call"],
      "carried turn",
    );
  });

  await test("a plain answer finishes with stop and carries nothing", () => {
    const result = readResponsesReply({
      status: "completed",
      output: [message("Hello")],
    });
    same(result.finishReason, "stop", "finish reason");
    same(result.responsesTurn, undefined, "turn");
    same(result.usage, undefined, "usage");
  });

  await test("an incomplete reply maps its reason", () => {
    for (const [reason, expected] of [
      ["max_output_tokens", "length"],
      ["content_filter", "content_filter"],
      ["reasoning_deadline_exceeded", "length"],
    ] as const) {
      const result = readResponsesReply({
        status: "incomplete",
        incomplete_details: { reason },
        output: [],
      });
      same(result.finishReason, expected, reason);
    }
  });

  await test("a failed reply throws the upstream's message and reports usage", async () => {
    let spent: unknown;
    const error = await failureOf(() =>
      readResponsesReply(
        {
          status: "failed",
          error: { code: "server_error", message: "model exploded" },
          usage: USAGE,
        },
        (usage) => {
          spent = usage;
        },
      ),
    );
    assert(/model exploded/.test(error.message), error.message);
    same(spent, CHAT_USAGE, "usage of the failed reply");
  });

  await test("a reply that never finished is not an answer", async () => {
    const error = await failureOf(() =>
      readResponsesReply({ status: "cancelled", output: [] }),
    );
    assert(/cancelled/.test(error.message), error.message);
  });

  section("stream");

  const created = frame({
    type: "response.created",
    response: { id: "resp_1", model: "gpt-6-astra", status: "in_progress" },
  });
  const textDelta = (delta: string) =>
    frame({ type: "response.output_text.delta", output_index: 1, delta });
  const done = (output_index: number, item: unknown) =>
    frame({ type: "response.output_item.done", output_index, item });
  const completed = frame({
    type: "response.completed",
    response: { id: "resp_1", status: "completed", usage: USAGE },
  });

  await test("deltas, interleaved tool calls and usage are collected", async () => {
    const added = (output_index: number, id: string, name: string) =>
      frame({
        type: "response.output_item.added",
        output_index,
        item: { ...call(id, name, ""), status: "in_progress" },
      });
    const argsDelta = (output_index: number, delta: string) =>
      frame({
        type: "response.function_call_arguments.delta",
        output_index,
        delta,
      });
    const summary = (summary_index: number, delta: string) =>
      frame({
        type: "response.reasoning_summary_text.delta",
        output_index: 0,
        summary_index,
        delta,
      });
    const text: string[] = [];
    const reasoning: string[] = [];
    const result = await parseResponsesStream(
      sse([
        created,
        summary(0, "Pl"),
        summary(0, "an."),
        summary(1, "Act."),
        done(0, REASONING),
        textDelta("Che"),
        textDelta("cking é."),
        done(1, message("Checking é.")),
        added(2, "call_1", "weather"),
        added(3, "call_2", "time"),
        argsDelta(2, '{"city":'),
        argsDelta(3, "{}"),
        argsDelta(2, '"Pune"}'),
        frame({
          type: "response.function_call_arguments.done",
          output_index: 2,
          arguments: '{"city":"Pune"}',
        }),
        done(2, call("call_1", "weather", '{"city":"Pune"}')),
        done(3, call("call_2", "time", "{}")),
        completed,
      ]),
      (delta) => text.push(delta),
      (delta) => reasoning.push(delta),
    );
    same(text, ["Che", "cking é."], "text deltas");
    same(result.text, "Checking é.", "text");
    same(reasoning.join(""), "Plan.\n\nAct.", "reasoning deltas");
    same(result.reasoning, "Plan.\n\nAct.", "reasoning");
    same(
      [...result.toolCalls.values()],
      [
        { id: "call_1", name: "weather", argsBuffered: '{"city":"Pune"}' },
        { id: "call_2", name: "time", argsBuffered: "{}" },
      ],
      "tool calls",
    );
    same(result.finishReason, "tool_calls", "finish reason");
    same(result.usage, CHAT_USAGE, "usage");
    same([result.id, result.model], ["resp_1", "gpt-6-astra"], "ids");
    same(
      result.responsesTurn,
      {
        items: [
          { type: "reasoning", item: REASONING },
          { type: "message", text: "Checking é." },
          { type: "function_call", callId: "call_1" },
          { type: "function_call", callId: "call_2" },
        ],
      },
      "carried turn",
    );
  });

  await test("an incomplete stream finishes with length and keeps partial arguments", async () => {
    const result = await parseResponsesStream(
      sse([
        created,
        frame({
          type: "response.output_item.added",
          output_index: 0,
          item: call("call_1", "weather", ""),
        }),
        frame({
          type: "response.function_call_arguments.delta",
          output_index: 0,
          delta: '{"ci',
        }),
        frame({
          type: "response.incomplete",
          response: {
            status: "incomplete",
            incomplete_details: { reason: "max_output_tokens" },
          },
        }),
      ]),
      () => undefined,
    );
    same(result.finishReason, "length", "finish reason");
    same(
      [...result.toolCalls.values()],
      [{ id: "call_1", name: "weather", argsBuffered: '{"ci' }],
      "tool calls",
    );
  });

  await test("a failed response throws and reports usage", async () => {
    let spent: unknown;
    const error = await failureOf(() =>
      parseResponsesStream(
        sse([
          created,
          frame({
            type: "response.failed",
            response: {
              status: "failed",
              error: { code: "server_error", message: "model exploded" },
              usage: USAGE,
            },
          }),
        ]),
        () => undefined,
        undefined,
        (usage) => {
          spent = usage;
        },
      ),
    );
    assert(/model exploded/.test(error.message), error.message);
    same(spent, CHAT_USAGE, "usage of the failed stream");
  });

  await test("an error event throws its message", async () => {
    const error = await failureOf(() =>
      parseResponsesStream(
        sse([
          created,
          textDelta("half"),
          frame({
            type: "error",
            code: "rate_limit_exceeded",
            message: "slow down",
            param: null,
          }),
        ]),
        () => undefined,
      ),
    );
    assert(/slow down/.test(error.message), error.message);
  });

  await test("a stream with no terminal event is truncated", async () => {
    const error = await failureOf(() =>
      parseResponsesStream(sse([created, textDelta("half")]), () => undefined),
    );
    same(
      (error as Error & { code?: string }).code,
      "OPENAI_COMPAT_STREAM_TRUNCATED",
      "error code",
    );
  });

  await test("an unreadable frame fails the stream", async () => {
    const error = await failureOf(() =>
      parseResponsesStream(
        sse([created, "data: {not json\n\n", completed]),
        () => undefined,
      ),
    );
    assert(error instanceof SyntaxError, String(error));
  });

  await test("an unreadable frame fails a stream that stays open", async () => {
    let cancelled = false;
    const open = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("data: {not json\n\n"));
      },
      cancel() {
        cancelled = true;
      },
    });
    let timer: NodeJS.Timeout | undefined;
    const error = await failureOf(() =>
      Promise.race([
        parseResponsesStream(open, () => undefined),
        new Promise((resolve) => {
          timer = setTimeout(() => resolve("still reading"), 1000);
        }),
      ]),
    );
    clearTimeout(timer);
    assert(error instanceof SyntaxError, String(error));
    assert(cancelled, "the body was not cancelled");
  });

  await test("a cancellation that never settles does not hold back the error", async () => {
    let spent: unknown;
    const open = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(
          new TextEncoder().encode(
            frame({
              type: "response.failed",
              response: {
                error: { code: "server_error", message: "model exploded" },
                usage: USAGE,
              },
            }),
          ),
        );
      },
      cancel: () => new Promise<void>(() => undefined),
    });
    let timer: NodeJS.Timeout | undefined;
    const error = await failureOf(() =>
      Promise.race([
        parseResponsesStream(
          open,
          () => undefined,
          undefined,
          (usage) => {
            spent = usage;
          },
        ),
        new Promise((resolve) => {
          timer = setTimeout(() => resolve("still waiting"), 1000);
        }),
      ]),
    );
    clearTimeout(timer);
    assert(/model exploded/.test(error.message), error.message);
    same(spent, CHAT_USAGE, "usage of the failed stream");
  });
});
