/**
 * Translation between the Chat Completions shapes the engine works in and
 * OpenAI's Responses API: the outgoing request, the JSON reply and the SSE
 * stream. Pure functions; the replies come out as OpenAICompatSSEResult with
 * usage under its Chat names, so callers need no second code path.
 */

import { createParser } from "eventsource-parser";
import type {
  OpenAICompatChatMessage,
  OpenAICompatChatRequest,
  OpenAICompatMessageContent,
  OpenAICompatResponseFormat,
  OpenAICompatSSEResult,
  OpenAICompatUsage,
  OpenAIResponsesInputContent,
  OpenAIResponsesInputItem,
  OpenAIResponsesOutputItem,
  OpenAIResponsesPhase,
  OpenAIResponsesReply,
  OpenAIResponsesRequest,
  OpenAIResponsesStreamEvent,
  OpenAIResponsesTextFormat,
  OpenAIResponsesTurn,
} from "../types/index.js";
import {
  streamFailure,
  upstreamFailure,
} from "./openaiChatCompletionsClient.js";
import {
  getFinishReasonMap,
  translateFinishReason,
} from "./rules/finishReasons.js";
import { getWireUsage, readWireUsage } from "./rules/wireUsage.js";

/** The smallest `max_output_tokens` the API accepts. */
const MIN_OUTPUT_TOKENS = 16;

const INCOMPLETE_REASONS = getFinishReasonMap(
  "openai-responses",
  "incompleteReason",
);
const RESPONSES_USAGE = getWireUsage("openai-responses");

/**
 * A symbol, so the carried turn survives the engine copying its messages and
 * never serializes into a Chat Completions body.
 */
const RESPONSES_TURN = Symbol("neurolink.responsesTurn");

export function withResponsesTurn(
  message: OpenAICompatChatMessage,
  turn: OpenAIResponsesTurn,
): OpenAICompatChatMessage {
  return Object.assign({}, message, { [RESPONSES_TURN]: turn });
}

function inputContent(
  content: string | OpenAICompatMessageContent[],
): string | OpenAIResponsesInputContent[] {
  if (typeof content === "string") {
    return content;
  }
  return content.map((part) =>
    part.type === "text"
      ? { type: "input_text", text: part.text }
      : {
          type: "input_image",
          image_url: part.image_url.url,
          ...(part.image_url.detail ? { detail: part.image_url.detail } : {}),
        },
  );
}

const assistantMessage = (
  content: string,
  phase: OpenAIResponsesPhase | undefined,
): OpenAIResponsesInputItem => ({
  role: "assistant",
  content,
  ...(phase ? { phase } : {}),
});

/**
 * The turn's items in the order the model sent them. The message is what goes
 * out: where model middleware edited its text, the joined text cannot say
 * which of several messages changed, so it goes out once, in the place and
 * with the phase of the last one.
 */
function assistantItems(
  message: Extract<OpenAICompatChatMessage, { role: "assistant" }>,
): OpenAIResponsesInputItem[] {
  const carried =
    (Reflect.get(message, RESPONSES_TURN) as OpenAIResponsesTurn | undefined)
      ?.items ?? [];
  const text =
    typeof message.content === "string"
      ? message.content
      : (message.content ?? [])
          .map((part) => (part.type === "text" ? part.text : ""))
          .join("");
  const calls = new Map<string, OpenAIResponsesInputItem>(
    (message.tool_calls ?? []).map((call) => [
      call.id,
      {
        type: "function_call",
        call_id: call.id,
        name: call.function.name,
        arguments: call.function.arguments,
      },
    ]),
  );
  const carriedMessages = carried.filter((entry) => entry.type === "message");
  const unedited = carriedMessages.map((entry) => entry.text).join("") === text;

  const items: OpenAIResponsesInputItem[] = [];
  // Reasoning is valid only in front of what it preceded, so it goes out with
  // the next item and is left behind when that item is.
  let reasoning: OpenAIResponsesInputItem[] = [];
  const emit = (item: OpenAIResponsesInputItem | undefined) => {
    if (item) {
      items.push(...reasoning, item);
    }
    reasoning = [];
  };
  const lastMessage = carriedMessages.at(-1);
  if (!lastMessage && text) {
    emit(assistantMessage(text, undefined));
  }
  for (const entry of carried) {
    if (entry.type === "reasoning") {
      reasoning.push(entry.item);
    } else if (entry.type === "function_call") {
      emit(calls.get(entry.callId));
      calls.delete(entry.callId);
    } else if (unedited) {
      if (entry.text) {
        emit(assistantMessage(entry.text, entry.phase));
      }
    } else if (entry === lastMessage) {
      emit(text ? assistantMessage(text, entry.phase) : undefined);
    }
  }
  // Calls the carried turn does not know, and reasoning nothing followed.
  items.push(...reasoning, ...calls.values());
  return items;
}

function inputItems(
  message: OpenAICompatChatMessage,
): OpenAIResponsesInputItem[] {
  if (message.role === "assistant") {
    return assistantItems(message);
  }
  if (message.role === "tool") {
    return [
      {
        type: "function_call_output",
        call_id: message.tool_call_id,
        output: message.content,
      },
    ];
  }
  return [{ role: message.role, content: inputContent(message.content) }];
}

function textFormat(
  format: OpenAICompatResponseFormat,
): OpenAIResponsesTextFormat {
  if (format.type !== "json_schema") {
    return { type: format.type };
  }
  const { name, schema, description, strict } = format.json_schema;
  return {
    type: "json_schema",
    name,
    schema,
    ...(description ? { description } : {}),
    strict: strict ?? false,
  };
}

/**
 * The Responses request for a final Chat Completions body, and the names of
 * the fields that have no equivalent, for the caller to warn about.
 */
export function toResponsesRequest(chat: OpenAICompatChatRequest): {
  body: OpenAIResponsesRequest;
  droppedFields: string[];
} {
  const {
    model,
    messages,
    stream,
    // Responses always reports usage on the final event.
    stream_options: _streamOptions,
    max_tokens,
    max_completion_tokens,
    temperature,
    top_p,
    tools,
    tool_choice,
    response_format,
    parallel_tool_calls,
    user,
    reasoning_effort,
    ...rest
  } = chat;
  const budget = max_completion_tokens ?? max_tokens;
  const body: OpenAIResponsesRequest = {
    model,
    input: messages.flatMap(inputItems),
    // Nothing is kept at OpenAI, so reasoning has to travel with the request.
    store: false,
    include: ["reasoning.encrypted_content"],
    ...(stream ? { stream: true as const } : {}),
    ...(tools
      ? {
          tools: tools.map(({ function: fn }) => ({
            type: "function" as const,
            name: fn.name,
            ...(fn.description ? { description: fn.description } : {}),
            parameters: fn.parameters,
            // Left unset, Responses tries strict mode and rewrites the schema.
            strict: fn.strict ?? false,
          })),
        }
      : {}),
    ...(tool_choice === undefined
      ? {}
      : {
          tool_choice:
            typeof tool_choice === "string"
              ? tool_choice
              : {
                  type: "function" as const,
                  name: tool_choice.function.name,
                },
        }),
    ...(parallel_tool_calls === undefined ? {} : { parallel_tool_calls }),
    ...(budget === undefined
      ? {}
      : { max_output_tokens: Math.max(budget, MIN_OUTPUT_TOKENS) }),
    ...(temperature === undefined ? {} : { temperature }),
    ...(top_p === undefined ? {} : { top_p }),
    ...(response_format
      ? { text: { format: textFormat(response_format) } }
      : {}),
    ...(reasoning_effort ? { reasoning: { effort: reasoning_effort } } : {}),
    ...(user === undefined ? {} : { user }),
  };
  const droppedFields = Object.entries(rest)
    .filter(([, value]) => value !== undefined)
    .map(([name]) => name);
  return { body, droppedFields };
}

function chatUsage(usage: unknown): OpenAICompatUsage | undefined {
  if (!usage) {
    return undefined;
  }
  const { input, output, total, cacheRead, reasoning } = readWireUsage(
    RESPONSES_USAGE,
    usage,
  );
  return {
    ...(input === undefined ? {} : { prompt_tokens: input }),
    ...(output === undefined ? {} : { completion_tokens: output }),
    ...(total === undefined ? {} : { total_tokens: total }),
    ...(cacheRead === undefined
      ? {}
      : { prompt_tokens_details: { cached_tokens: cacheRead } }),
    ...(reasoning === undefined
      ? {}
      : { completion_tokens_details: { reasoning_tokens: reasoning } }),
  };
}

const outputText = (
  item: Extract<OpenAIResponsesOutputItem, { type: "message" }>,
): string =>
  (item.content ?? [])
    // A refusal part is not answer text, as on Chat Completions.
    .map((part) => (part.type === "output_text" ? (part.text ?? "") : ""))
    .join("");

/** Tool calls and what to send back, from output items in their output order. */
function readOutput(
  output: ReadonlyArray<OpenAIResponsesOutputItem | undefined>,
): Pick<OpenAICompatSSEResult, "toolCalls" | "responsesTurn"> {
  const toolCalls: OpenAICompatSSEResult["toolCalls"] = new Map();
  const items: OpenAIResponsesTurn["items"] = [];
  // Without reasoning, a phase or a call ahead of the text, the message alone
  // rebuilds the turn and there is nothing to carry.
  let needed = false;
  let messages = 0;
  output.forEach((item, index) => {
    if (item?.type === "reasoning") {
      items.push({ type: "reasoning", item });
      needed = true;
    } else if (item?.type === "function_call") {
      toolCalls.set(index, {
        id: item.call_id,
        name: item.name,
        argsBuffered: item.arguments ?? "",
      });
      items.push({ type: "function_call", callId: item.call_id });
    } else if (item?.type === "message") {
      messages += 1;
      needed ||= !!item.phase || toolCalls.size > 0 || messages > 1;
      items.push({
        type: "message",
        text: outputText(item),
        ...(item.phase ? { phase: item.phase } : {}),
      });
    }
  });
  return { toolCalls, ...(needed ? { responsesTurn: { items } } : {}) };
}

function finishReason(
  reply: OpenAIResponsesReply,
  calledTools: boolean,
): OpenAICompatSSEResult["finishReason"] {
  if (reply.status === "incomplete") {
    return translateFinishReason(
      INCOMPLETE_REASONS,
      reply.incomplete_details?.reason,
    ) as OpenAICompatSSEResult["finishReason"];
  }
  return calledTools ? "tool_calls" : "stop";
}

/**
 * A non-streaming `response` object as one step's result. `onFailedUsage` is
 * told the usage of a reply that failed: those tokens were spent.
 */
export function readResponsesReply(
  reply: OpenAIResponsesReply,
  onFailedUsage?: (usage: OpenAICompatUsage) => void,
): OpenAICompatSSEResult {
  const usage = chatUsage(reply.usage);
  const failed = <E>(error: E): E => {
    if (usage) {
      onFailedUsage?.(usage);
    }
    return error;
  };
  if (reply.error) {
    throw failed(
      upstreamFailure("Upstream answered with an error body: ", reply.error, 0),
    );
  }
  if (reply.status !== "completed" && reply.status !== "incomplete") {
    throw failed(
      streamFailure(
        "OPENAI_COMPAT_STREAM_FINISH_ERROR",
        `Upstream ended the response with status "${reply.status}".`,
        { partialTextLength: 0 },
      ),
    );
  }
  const output = reply.output ?? [];
  let text = "";
  const summaries: string[] = [];
  for (const item of output) {
    if (item.type === "message") {
      text += outputText(item);
    } else if (item.type === "reasoning") {
      summaries.push(...(item.summary ?? []).map((part) => part.text));
    }
  }
  const read = readOutput(output);
  return {
    text,
    reasoning: summaries.join("\n\n"),
    ...read,
    finishReason: finishReason(reply, read.toolCalls.size > 0),
    ...(usage ? { usage } : {}),
    ...(reply.id ? { id: reply.id } : {}),
    ...(reply.model ? { model: reply.model } : {}),
  };
}

/** The streamed counterpart of readResponsesReply; same contract as parseSSEStream. */
export async function parseResponsesStream(
  body: ReadableStream<Uint8Array>,
  onTextDelta: (delta: string) => void,
  onReasoningDelta?: (delta: string) => void,
  onFailedUsage?: (usage: OpenAICompatUsage) => void,
): Promise<OpenAICompatSSEResult> {
  const result: OpenAICompatSSEResult = {
    text: "",
    reasoning: "",
    toolCalls: new Map(),
    finishReason: null,
    usage: undefined,
  };
  // By output_index; a call is replaced by its finished item when that lands.
  const output: Array<OpenAIResponsesOutputItem | undefined> = [];
  let terminal: OpenAIResponsesReply | undefined;
  let streamError: Error | undefined;
  let parseError: Error | undefined;
  let summaryPart: string | undefined;

  const note = (reply: OpenAIResponsesReply) => {
    result.id ??= reply.id;
    result.model ??= reply.model;
    result.usage = chatUsage(reply.usage) ?? result.usage;
  };

  const handle = (event: OpenAIResponsesStreamEvent) => {
    switch (event.type) {
      case "response.created":
        note(event.response);
        break;
      case "response.completed":
      case "response.incomplete":
        note(event.response);
        terminal = event.response;
        break;
      case "response.failed":
        note(event.response);
        streamError = upstreamFailure(
          "Upstream sent an error frame mid-stream: ",
          event.response.error ?? {},
          result.text.length,
        );
        break;
      case "error":
        streamError = upstreamFailure(
          "Upstream sent an error frame mid-stream: ",
          event,
          result.text.length,
        );
        break;
      case "response.output_item.added":
      case "response.output_item.done":
        output[event.output_index] = event.item;
        break;
      case "response.output_text.delta":
        result.text += event.delta;
        onTextDelta(event.delta);
        break;
      case "response.reasoning_summary_text.delta": {
        const part = `${event.output_index}:${event.summary_index}`;
        const delta =
          summaryPart !== undefined && summaryPart !== part
            ? `\n\n${event.delta}`
            : event.delta;
        summaryPart = part;
        result.reasoning += delta;
        onReasoningDelta?.(delta);
        break;
      }
      case "response.function_call_arguments.delta":
      case "response.function_call_arguments.done": {
        const item = output[event.output_index];
        if (item?.type === "function_call") {
          output[event.output_index] = {
            ...item,
            arguments:
              event.type === "response.function_call_arguments.done"
                ? event.arguments
                : (item.arguments ?? "") + event.delta,
          };
        }
        break;
      }
    }
  };

  const parser = createParser({
    onEvent: ({ data }) => {
      if (streamError || parseError || !data || data === "[DONE]") {
        return;
      }
      try {
        handle(JSON.parse(data) as OpenAIResponsesStreamEvent);
      } catch (error) {
        parseError = error instanceof Error ? error : new Error(String(error));
      }
    },
  });
  const failed = <E>(error: E): E => {
    if (result.usage) {
      onFailedUsage?.(result.usage);
    }
    return error;
  };
  const decoder = new TextDecoder();
  const reader = body.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      parser.feed(decoder.decode(value, { stream: true }));
      if (streamError || parseError) {
        // Not awaited: the error must not wait for, or be replaced by, cleanup.
        void reader.cancel().catch(() => undefined);
        break;
      }
    }
    parser.feed(decoder.decode());
  } catch (readError) {
    throw failed(readError);
  } finally {
    reader.releaseLock();
  }
  if (parseError || streamError) {
    throw failed(parseError ?? streamError);
  }
  if (!terminal) {
    throw failed(
      streamFailure(
        "OPENAI_COMPAT_STREAM_TRUNCATED",
        "Stream ended before response.completed or response.incomplete; the response is incomplete.",
        { partialTextLength: result.text.length },
      ),
    );
  }
  const read = readOutput(output);
  return {
    ...result,
    ...read,
    finishReason: finishReason(terminal, read.toolCalls.size > 0),
  };
}
