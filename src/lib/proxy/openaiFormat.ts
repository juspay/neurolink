/**
 * OpenAI Chat Completions API format conversion layer.
 *
 * Provides a request parser (OpenAI -> NeuroLink), a response serializer
 * (NeuroLink -> OpenAI), a streaming SSE state machine, and an error
 * envelope helper.  Together they allow NeuroLink to act as a
 * drop-in OpenAI API proxy.
 *
 * Reference: https://platform.openai.com/docs/api-reference/chat/create
 */

import { jsonSchema, tool } from "../utils/tool.js";
import { randomBytes } from "crypto";
import type {
  ChatMessage,
  ClaudeContentBlock,
  ClaudeMessage,
  ClaudeRequest,
  ClaudeResponse,
  InternalResult,
  OpenAICompletionRequest,
  OpenAICompletionResponse,
  OpenAIErrorResponse,
  OpenAIReplyNote,
  OpenAIStreamChunk,
  OpenAIToolCall,
  OpenAIUsage,
  ParsedOpenAIRequest,
  StreamLifecycleState,
  TokenUsage,
} from "../types/index.js";
import { normalizeJsonSchemaObject } from "../utils/schemaConversion.js";
import { applyClaudeRequestCacheBreakpoints } from "../utils/anthropicCacheBreakpoints.js";
import {
  getFinishReasonMap,
  translateFinishReason,
} from "../providers/rules/finishReasons.js";

const TO_OPENAI_FINISH = getFinishReasonMap("proxy", "toOpenAI");

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Generate a unique chat completion ID in the OpenAI format. */
export function generateChatCompletionId(): string {
  return `chatcmpl-${randomBytes(12).toString("base64url").slice(0, 24)}`;
}

/** Generate an OpenAI-format tool call ID (`call_` + random chars). */
export function generateOpenAIToolCallId(): string {
  return `call_${randomBytes(12).toString("base64url").slice(0, 24)}`;
}

// ---------------------------------------------------------------------------
// Request parser: OpenAI -> NeuroLink internal format
// ---------------------------------------------------------------------------

/**
 * Parse an incoming OpenAI Chat Completions request into an intermediate
 * representation consumable by NeuroLink's generate/stream pipeline.
 *
 * Handles:
 * - System prompt extraction from system messages
 * - Message flattening (text + image parts)
 * - Tool definition conversion
 * - tool_choice mapping
 * - top_p, temperature, max_tokens pass-through
 */
export function parseOpenAIRequest(
  body: OpenAICompletionRequest,
): ParsedOpenAIRequest {
  // --- system prompt ---
  const systemParts: string[] = [];
  for (const msg of body.messages) {
    if (msg.role === "system") {
      systemParts.push(msg.content);
    }
  }
  const systemPrompt =
    systemParts.length > 0 ? systemParts.join("\n\n") : undefined;

  // --- messages ---
  // Find the index of the last user message so we can distinguish the
  // current turn from history.  Images from historical messages are kept
  // inline as text references; only images from the latest user message
  // are extracted into the top-level `images` array.
  const conversationMessages: Array<{ role: string; content: string }> = [];
  const images: string[] = [];
  let lastUserPrompt = "";

  let lastUserMsgIdx = -1;
  for (let i = body.messages.length - 1; i >= 0; i--) {
    if (body.messages[i].role === "user") {
      lastUserMsgIdx = i;
      break;
    }
  }

  // NOTE: This loop intentionally does NOT use MessageBuilder because the proxy
  // layer translates between OpenAI's wire format and NeuroLink's internal
  // representation. MessageBuilder is for SDK-side message construction from
  // user inputs (files, images, etc.).
  for (let msgIdx = 0; msgIdx < body.messages.length; msgIdx++) {
    const msg = body.messages[msgIdx];
    const isLatestUserMsg = msgIdx === lastUserMsgIdx;

    if (msg.role === "system") {
      // System messages are already extracted above; skip them in the
      // conversation history to avoid duplication.
      continue;
    }

    if (msg.role === "user") {
      if (typeof msg.content === "string") {
        conversationMessages.push({ role: msg.role, content: msg.content });
        lastUserPrompt = msg.content;
      } else if (Array.isArray(msg.content)) {
        const textParts: string[] = [];
        for (const part of msg.content) {
          if (part.type === "text") {
            textParts.push(part.text);
          } else if (part.type === "image_url") {
            if (isLatestUserMsg) {
              images.push(part.image_url.url);
            } else {
              textParts.push("[image]");
            }
          }
        }
        const combined = textParts.join("\n");
        conversationMessages.push({ role: msg.role, content: combined });
        lastUserPrompt = combined;
      }
    } else if (msg.role === "assistant") {
      const textParts: string[] = [];
      if (msg.content) {
        textParts.push(openAIText(msg.content));
      }
      if (msg.tool_calls) {
        for (const tc of msg.tool_calls) {
          textParts.push(
            `[tool_use:${tc.id}:${tc.function.name}] ${argumentsText(tc.function.arguments)}`,
          );
        }
      }
      const combined = textParts.join("\n");
      conversationMessages.push({ role: msg.role, content: combined });
    } else if (msg.role === "tool") {
      conversationMessages.push({
        role: "user",
        content: `[tool_result:${msg.tool_call_id}] ${openAIText(msg.content)}`,
      });
    }
  }

  // --- tools ---
  const tools: ParsedOpenAIRequest["tools"] = {};
  if (body.tools) {
    for (const t of body.tools) {
      tools[t.function.name] = tool({
        description: t.function.description ?? "",
        inputSchema: jsonSchema(
          normalizeJsonSchemaObject(
            t.function.parameters ?? { type: "object" as const },
          ),
        ),
      });
    }
  }

  // --- tool_choice ---
  let toolChoice: ParsedOpenAIRequest["toolChoice"];
  let toolChoiceName: string | undefined;
  if (body.tool_choice) {
    if (typeof body.tool_choice === "string") {
      switch (body.tool_choice) {
        case "auto":
          toolChoice = "auto";
          break;
        case "required":
          toolChoice = "required";
          break;
        case "none":
          toolChoice = "none";
          break;
      }
    } else if (
      typeof body.tool_choice === "object" &&
      body.tool_choice.type === "function"
    ) {
      toolChoice = "required";
      toolChoiceName = body.tool_choice.function.name;
    }
  }

  // --- stop sequences ---
  let stopSequences: string[] | undefined;
  if (body.stop) {
    stopSequences = Array.isArray(body.stop) ? body.stop : [body.stop];
  }

  // --- response format ---
  let responseFormat: ParsedOpenAIRequest["responseFormat"];
  if (body.response_format) {
    responseFormat = {
      type: body.response_format.type,
      jsonSchema: body.response_format.json_schema,
    };
  }

  const endsInResult = dialogue(body.messages).at(-1)?.role === "tool";
  const paired = pairsToolTurns(body.messages);
  const toolHistory = paired
    ? buildToolHistory(body, conversationMessages, images.length > 0)
    : undefined;
  const endsWithResult = endsInResult && toolHistory !== undefined;
  // Tool turns that do not pair up stay as text, so whatever ends such a
  // request, a call or a result included, is the newest thing to send.
  const prompt = endsWithResult
    ? ""
    : paired
      ? // Without any text a new image after a tool result would look like a
        // request that continues from that result.
        !lastUserPrompt.trim() &&
        images.length > 0 &&
        toolHistory?.at(-2)?.role === "tool_result"
        ? "[image]"
        : lastUserPrompt
      : (conversationMessages.at(-1)?.content ?? lastUserPrompt);

  const wire = collectOpenAIWireFields(body);

  return {
    model: body.model,
    ...(Object.keys(wire).length > 0 ? { wireFields: wire } : {}),
    maxTokens: body.max_tokens ?? body.max_completion_tokens ?? 4096,
    temperature: body.temperature,
    topP: body.top_p,
    systemPrompt,
    stream: body.stream === true,
    includeUsage: body.stream_options?.include_usage === true,
    prompt,
    ...(toolHistory
      ? {
          toolHistory: endsWithResult ? toolHistory : toolHistory.slice(0, -1),
        }
      : {}),
    images,
    conversationMessages,
    tools,
    toolChoice,
    toolChoiceName,
    stopSequences,
    responseFormat,
  };
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;

/** The text of a message's content, which OpenAI also allows as text parts. */
function openAIText(content: unknown): string {
  if (Array.isArray(content)) {
    return content
      .map((part) => (part as { text?: unknown } | null)?.text)
      .filter((text): text is string => typeof text === "string")
      .join("\n");
  }
  return content === null || content === undefined ? "" : jsonText(content);
}

/** A string as it is; any other value as its JSON text. */
function jsonText(value: unknown): string {
  return typeof value === "string" ? value : JSON.stringify(value);
}

/** Tool-call arguments as text, when the caller sent any. */
function argumentsText(value: unknown): string | undefined {
  return value === undefined || value === null ? undefined : jsonText(value);
}

function toolArguments(raw: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

/** The turns of the conversation: instructions are not turns. */
function dialogue(
  messages: OpenAICompletionRequest["messages"],
): OpenAICompletionRequest["messages"] {
  return messages.filter(
    (m) => m.role !== "system" && (m.role as string) !== "developer",
  );
}

/**
 * Whether every assistant tool call has its result before the conversation
 * moves on, and every result its call. The history replay drops an unpaired
 * one, so such a request is not replayed as tool turns.
 */
function pairsToolTurns(
  messages: OpenAICompletionRequest["messages"],
): boolean {
  const pending = new Set<string>();
  for (const msg of dialogue(messages)) {
    if (msg.role === "tool") {
      if (!pending.delete(msg.tool_call_id)) {
        return false;
      }
      continue;
    }
    if (pending.size > 0) {
      return false;
    }
    if (msg.role === "assistant") {
      for (const call of msg.tool_calls || []) {
        // Two calls with one id cannot each get a result.
        if (pending.has(call.id)) {
          return false;
        }
        pending.add(call.id);
      }
    }
  }
  return pending.size === 0;
}

/**
 * Paired messages with each batch of tool results in the order of its calls,
 * for the providers that pair the two by position.
 */
function resultsInCallOrder(
  messages: OpenAICompletionRequest["messages"],
): OpenAICompletionRequest["messages"] {
  const place = new Map<string, number>();
  const ordered: OpenAICompletionRequest["messages"] = [];
  for (const msg of messages) {
    if (msg.role === "tool") {
      // Paired, so every place after the calls is filled before the next turn.
      ordered[place.get(msg.tool_call_id) ?? ordered.length] = msg;
      continue;
    }
    ordered.push(msg);
    if (msg.role === "assistant" && msg.tool_calls?.length) {
      const first = ordered.length;
      place.clear();
      msg.tool_calls.forEach((call, index) =>
        place.set(call.id, first + index),
      );
    }
  }
  return ordered;
}

/**
 * The request's messages (system ones aside) as SDK history rows, with each
 * assistant tool call and tool result as its own row so the provider receives
 * them as tool turns. Undefined when the request has no tool turn.
 * `flat` holds the same messages' text, one entry per non-system message.
 */
function buildToolHistory(
  body: OpenAICompletionRequest,
  flat: Array<{ role: string; content: string }>,
  hasImages: boolean,
): ChatMessage[] | undefined {
  const messages = resultsInCallOrder(dialogue(body.messages));
  if (
    !messages.some(
      (m) =>
        m.role === "tool" || (m.role === "assistant" && m.tool_calls?.length),
    )
  ) {
    return undefined;
  }
  const names = new Map<string, string>();
  const rows: ChatMessage[] = [];
  const push = (row: Omit<ChatMessage, "id">) =>
    rows.push({ id: `openai-${rows.length}`, ...row });
  let flatIndex = 0;
  // Calls of one assistant message ran together, those of the next after them.
  let stepIndex = -1;
  const latestUser = messages.map((m) => m.role).lastIndexOf("user");
  for (const [index, msg] of messages.entries()) {
    // A role the flat list skips (not user, assistant or tool) has no entry.
    if (
      msg.role !== "user" &&
      msg.role !== "assistant" &&
      msg.role !== "tool"
    ) {
      continue;
    }
    // Nor has a user message whose content is neither text nor parts.
    const listed =
      msg.role !== "user" ||
      typeof msg.content === "string" ||
      Array.isArray(msg.content);
    const entry = listed ? flat[flatIndex++] : undefined;
    if (msg.role === "tool") {
      push({
        role: "tool_result",
        content: openAIText(msg.content),
        toolCallId: argumentsText(msg.tool_call_id),
        tool: names.get(msg.tool_call_id),
        metadata: { fromWire: true, stepIndex },
      });
    } else if (msg.role === "assistant" && msg.tool_calls?.length) {
      if (msg.content) {
        push({ role: "assistant", content: openAIText(msg.content) });
      }
      stepIndex++;
      for (const call of msg.tool_calls) {
        const name = argumentsText(call.function.name);
        const raw = argumentsText(call.function.arguments);
        names.set(call.id, name ?? "unknown");
        push({
          role: "tool_call",
          content: "",
          toolCallId: argumentsText(call.id),
          tool: name,
          args: toolArguments(raw ?? ""),
          metadata: {
            fromWire: true,
            stepIndex,
            rawArguments: raw,
          },
        });
      }
    } else {
      // An image-only turn still needs a row: the builder puts the images of
      // a tool turn back on it.
      const placeholder = hasImages && index === latestUser ? "[image]" : "";
      const text = entry?.content ?? "";
      push({
        role: msg.role,
        content: text.trim() ? text : placeholder || text,
      });
    }
  }
  return rows;
}

/**
 * Request fields the SDK has no option for. They travel to the upstream body
 * as written, which only a Chat Completions target reads. A value that asks
 * for the default is left out, because some upstreams reject the field.
 */
export function collectOpenAIWireFields(
  body: OpenAICompletionRequest,
): Record<string, unknown> {
  const wire: Record<string, unknown> = {};
  if (Number.isInteger(body.seed)) {
    wire.seed = body.seed;
  }
  if (typeof body.presence_penalty === "number" && body.presence_penalty) {
    wire.presence_penalty = body.presence_penalty;
  }
  if (typeof body.frequency_penalty === "number" && body.frequency_penalty) {
    wire.frequency_penalty = body.frequency_penalty;
  }
  const bias = Object.values(body.logit_bias ?? {});
  if (
    !Array.isArray(body.logit_bias) &&
    bias.length > 0 &&
    bias.every((value) => typeof value === "number")
  ) {
    wire.logit_bias = body.logit_bias;
  }
  if (body.parallel_tool_calls === false && body.tools?.length) {
    wire.parallel_tool_calls = false;
  }
  const format = body.response_format;
  if (
    format?.type === "json_object" ||
    (format?.type === "json_schema" &&
      isRecord(format.json_schema) &&
      !Array.isArray(format.json_schema))
  ) {
    wire.response_format = format;
  }
  return wire;
}

// ---------------------------------------------------------------------------
// Response serializer: NeuroLink result -> OpenAI response
// ---------------------------------------------------------------------------

/**
 * Map NeuroLink finish-reason strings to OpenAI finish_reason values.
 */
function mapFinishReason(
  finishReason: string | undefined,
): "stop" | "tool_calls" | "length" | "content_filter" | null {
  return translateFinishReason(TO_OPENAI_FINISH, finishReason) as
    | "stop"
    | "tool_calls"
    | "length"
    | "content_filter"
    | null;
}

/** Add cache to the prompt total; reasoning is already part of completion. */
function toOpenAIUsage(usage: TokenUsage | undefined): OpenAIUsage {
  const promptTokens =
    (usage?.input ?? 0) +
    (usage?.cacheReadTokens ?? 0) +
    (usage?.cacheCreationTokens ?? 0);
  const completionTokens = usage?.output ?? 0;
  return {
    prompt_tokens: promptTokens,
    completion_tokens: completionTokens,
    total_tokens: usage?.total ?? promptTokens + completionTokens,
    ...(usage?.cacheReadTokens !== undefined && {
      prompt_tokens_details: { cached_tokens: usage.cacheReadTokens },
    }),
    ...(usage?.reasoning !== undefined && {
      completion_tokens_details: { reasoning_tokens: usage.reasoning },
    }),
  };
}

/** The reply's mark, when it was made without the asked-for JSON mode. */
function jsonModeNote(dropped = false): { neurolink?: OpenAIReplyNote } {
  return dropped ? { neurolink: { response_format_dropped: true } } : {};
}

/** Serialize a NeuroLink GenerateResult into an OpenAI Chat Completions response. */
export function serializeOpenAIResponse(
  result: InternalResult,
  requestModel: string,
): OpenAICompletionResponse {
  const inferredFinishReason =
    result.toolCalls &&
    result.toolCalls.length > 0 &&
    (!result.finishReason || result.finishReason === "stop")
      ? "tool_calls"
      : result.finishReason;

  // Build tool_calls array if present
  let toolCalls: OpenAIToolCall[] | undefined;
  if (result.toolCalls && result.toolCalls.length > 0) {
    toolCalls = result.toolCalls.map((tc) => ({
      id: tc.toolCallId || generateOpenAIToolCallId(),
      type: "function" as const,
      function: {
        name: tc.toolName,
        arguments: tc.rawArguments || JSON.stringify(tc.args ?? {}),
      },
    }));
  }

  // Content is null when only tool calls are present (no text content)
  const content = toolCalls && !result.content ? null : result.content || "";

  return {
    id: generateChatCompletionId(),
    object: "chat.completion",
    created: Math.floor(Date.now() / 1000),
    model: result.model ?? requestModel,
    choices: [
      {
        index: 0,
        message: {
          role: "assistant",
          content,
          ...(toolCalls ? { tool_calls: toolCalls } : {}),
        },
        finish_reason: mapFinishReason(inferredFinishReason),
      },
    ],
    usage: toOpenAIUsage(result.usage),
    ...jsonModeNote(result.jsonModeDropped),
  };
}

// ---------------------------------------------------------------------------
// Error envelope
// ---------------------------------------------------------------------------

/** Map HTTP status codes to OpenAI error types. */
function errorTypeFromStatus(status: number): string {
  switch (status) {
    case 400:
      return "invalid_request_error";
    case 401:
      return "authentication_error";
    case 403:
      return "permission_error";
    case 404:
      return "not_found_error";
    case 429:
      return "rate_limit_error";
    default:
      return status >= 500 ? "server_error" : "invalid_request_error";
  }
}

/**
 * Build an OpenAI-compatible error envelope.
 */
export function buildOpenAIError(
  status: number,
  message: string,
): OpenAIErrorResponse {
  return {
    error: {
      message,
      type: errorTypeFromStatus(status),
      code: null,
    },
  };
}

// ---------------------------------------------------------------------------
// SSE helpers
// ---------------------------------------------------------------------------

/**
 * Format a single OpenAI SSE frame.
 * OpenAI uses only `data:` lines (no `event:` prefix unlike Claude).
 */
export function formatOpenAISSE(data: unknown): string {
  return `data: ${JSON.stringify(data)}\n\n`;
}

// ---------------------------------------------------------------------------
// Streaming SSE state machine
// ---------------------------------------------------------------------------

/**
 * Stateful SSE serializer that emits a well-formed OpenAI streaming response.
 *
 * Tracks lifecycle state (`idle` -> `streaming` -> `done`) and the current
 * tool call index for multi-tool streaming.
 *
 * Usage:
 * ```ts
 * const sse = new OpenAIStreamSerializer(requestModel);
 *
 * // Start the stream
 * yield* sse.start();
 *
 * // Text deltas
 * for await (const chunk of textStream) {
 *   yield* sse.pushDelta(chunk);
 * }
 *
 * // Tool use
 * yield* sse.pushToolUse(toolId, toolName, toolInput);
 *
 * // Finalize
 * yield* sse.finish("stop", usage);
 * ```
 */
export class OpenAIStreamSerializer {
  private state: StreamLifecycleState = "idle";
  private readonly id: string;
  private readonly model: string;
  private started = false;
  private toolCallIndex = -1;

  /**
   * `usageAsked`: the caller set `stream_options.include_usage`, so the usage
   * goes in a chunk of its own after the one with the finish reason.
   */
  constructor(
    model: string,
    private readonly usageAsked = false,
  ) {
    this.id = generateChatCompletionId();
    this.model = model;
  }

  /** Current lifecycle state (exposed for testing). */
  getState(): StreamLifecycleState {
    return this.state;
  }

  // -----------------------------------------------------------------------
  // Internal helpers
  // -----------------------------------------------------------------------

  private makeChunk(
    delta: OpenAIStreamChunk["choices"][0]["delta"],
    finishReason: string | null = null,
    usage?: OpenAIStreamChunk["usage"],
  ): OpenAIStreamChunk {
    return {
      id: this.id,
      object: "chat.completion.chunk",
      created: Math.floor(Date.now() / 1000),
      model: this.model,
      choices: [
        {
          index: 0,
          delta,
          finish_reason: finishReason,
        },
      ],
      ...(usage ? { usage } : this.usageAsked ? { usage: null } : {}),
    };
  }

  // -----------------------------------------------------------------------
  // Public API
  // -----------------------------------------------------------------------

  /**
   * Emit the opening frame with `role: "assistant"`.
   */
  *start(): Generator<string> {
    if (this.state !== "idle") {
      return;
    }

    this.started = true;
    this.state = "streaming";

    yield formatOpenAISSE(this.makeChunk({ role: "assistant" }));
  }

  /**
   * Push a text content delta.
   */
  *pushDelta(text: string): Generator<string> {
    if (this.state === "done" || this.state === "error") {
      return;
    }

    if (!this.started) {
      yield* this.start();
    }

    yield formatOpenAISSE(this.makeChunk({ content: text }));
  }

  /**
   * Push the start of a tool call (id, name, empty arguments).
   */
  *pushToolCallStart(id: string, name: string): Generator<string> {
    if (this.state === "done" || this.state === "error") {
      return;
    }

    if (!this.started) {
      yield* this.start();
    }

    this.toolCallIndex += 1;

    yield formatOpenAISSE(
      this.makeChunk({
        tool_calls: [
          {
            index: this.toolCallIndex,
            id,
            type: "function",
            function: { name, arguments: "" },
          },
        ],
      }),
    );
  }

  /**
   * Push an arguments delta for the current tool call.
   */
  *pushToolCallArgDelta(index: number, argsChunk: string): Generator<string> {
    if (this.state === "done" || this.state === "error") {
      return;
    }

    yield formatOpenAISSE(
      this.makeChunk({
        tool_calls: [
          {
            index,
            function: { arguments: argsChunk },
          },
        ],
      }),
    );
  }

  /**
   * Push a complete tool use: emits tool call start followed by chunked
   * argument deltas (~100 chars per chunk).
   */
  *pushToolUse(id: string, name: string, input: unknown): Generator<string> {
    if (this.state === "done" || this.state === "error") {
      return;
    }

    yield* this.pushToolCallStart(id, name);

    // A string is the model's own arguments text.
    const jsonStr =
      typeof input === "string" && input ? input : JSON.stringify(input || {});
    const CHUNK_SIZE = 100;
    const currentIndex = this.toolCallIndex;

    for (let i = 0; i < jsonStr.length; i += CHUNK_SIZE) {
      const chunk = jsonStr.slice(i, i + CHUNK_SIZE);
      yield* this.pushToolCallArgDelta(currentIndex, chunk);
    }

    // If the input was empty, still emit at least one delta
    if (jsonStr.length === 0) {
      yield* this.pushToolCallArgDelta(currentIndex, "{}");
    }
  }

  /**
   * Finalize the stream: emit finish_reason chunk, then `data: [DONE]`.
   */
  *finish(
    finishReason?: string,
    usage?: TokenUsage,
    jsonModeDropped = false,
  ): Generator<string> {
    if (this.state === "idle") {
      yield* this.start();
    }

    if (this.state === "done" || this.state === "error") {
      return;
    }

    const mappedReason = mapFinishReason(finishReason) ?? "stop";
    const usagePayload = usage ? toOpenAIUsage(usage) : undefined;

    const note = jsonModeNote(jsonModeDropped);

    if (this.usageAsked) {
      yield formatOpenAISSE({ ...this.makeChunk({}, mappedReason), ...note });
      if (usagePayload) {
        yield formatOpenAISSE({
          ...this.makeChunk({}, null, usagePayload),
          choices: [],
        });
      }
    } else {
      yield formatOpenAISSE({
        ...this.makeChunk({}, mappedReason, usagePayload),
        ...note,
      });
    }
    yield "data: [DONE]\n\n";

    this.state = "done";
  }

  /**
   * Emit an error event.  Transitions to terminal ERROR state.
   */
  *emitError(message: string): Generator<string> {
    this.state = "error";
    yield formatOpenAISSE({
      error: { message, type: "server_error" },
    });
  }
}

// ---------------------------------------------------------------------------
// OpenAI <-> Claude (Anthropic) format bridge
// ---------------------------------------------------------------------------

/**
 * Convert an OpenAI Chat Completions request to a Claude Messages API request.
 *
 * Used by the OpenAI proxy endpoint to internally loopback requests targeting
 * Claude models through the proxy's native /v1/messages passthrough path,
 * so they benefit from OAuth account rotation, retry, SSE interception, etc.
 */
export function convertOpenAIToClaudeRequest(
  openai: OpenAICompletionRequest,
): ClaudeRequest {
  // --- system messages ---
  const systemMessages = openai.messages.filter(
    (m) => m.role === "system",
  ) as Array<{
    role: "system";
    content: string;
  }>;
  const system =
    systemMessages.length > 0
      ? systemMessages.map((m) => ({ type: "text" as const, text: m.content }))
      : undefined;

  // --- conversation messages ---
  const messages: ClaudeMessage[] = [];
  for (const msg of openai.messages) {
    if (msg.role === "system") {
      continue;
    }

    if (msg.role === "user") {
      if (typeof msg.content === "string") {
        messages.push({ role: "user", content: msg.content });
      } else if (Array.isArray(msg.content)) {
        const blocks: ClaudeContentBlock[] = msg.content.map((part) => {
          if (part.type === "text") {
            return { type: "text", text: part.text };
          }
          if (part.type === "image_url") {
            return {
              type: "image",
              source: { type: "url" as const, url: part.image_url.url },
            };
          }
          return { type: "text", text: "" };
        });
        messages.push({ role: "user", content: blocks });
      }
    } else if (msg.role === "assistant") {
      const blocks: ClaudeContentBlock[] = [];
      if (msg.content) {
        blocks.push({ type: "text", text: msg.content });
      }
      if (msg.tool_calls) {
        for (const tc of msg.tool_calls) {
          let input: Record<string, unknown>;
          try {
            const args: unknown = tc.function.arguments;
            // An object sent in place of its JSON text is taken as it is.
            input = !args
              ? {}
              : isRecord(args) && !Array.isArray(args)
                ? args
                : (JSON.parse(String(args)) as Record<string, unknown>);
          } catch {
            input = {};
          }
          blocks.push({
            type: "tool_use",
            id: tc.id,
            name: tc.function.name,
            input,
          });
        }
      }
      messages.push({
        role: "assistant",
        content:
          blocks.length === 1 && blocks[0].type === "text"
            ? blocks[0].text
            : blocks,
      });
    } else if (msg.role === "tool") {
      messages.push({
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: msg.tool_call_id,
            // An object is not a content Claude takes: send its JSON text.
            content:
              isRecord(msg.content) && !Array.isArray(msg.content)
                ? jsonText(msg.content)
                : msg.content,
          },
        ],
      });
    }
  }

  // --- tools ---
  const tools = openai.tools?.map((t) => ({
    name: t.function.name,
    description: t.function.description || "",
    input_schema: t.function.parameters,
  }));

  // --- tool_choice ---
  let tool_choice: ClaudeRequest["tool_choice"];
  if (openai.tool_choice === "auto") {
    tool_choice = { type: "auto" };
  } else if (openai.tool_choice === "required") {
    tool_choice = { type: "any" };
  } else if (openai.tool_choice === "none") {
    tool_choice = { type: "none" };
  } else if (
    typeof openai.tool_choice === "object" &&
    openai.tool_choice.type === "function"
  ) {
    tool_choice = { type: "tool", name: openai.tool_choice.function.name };
  }

  const result: ClaudeRequest = {
    model: openai.model,
    messages,
    max_tokens: openai.max_tokens ?? openai.max_completion_tokens ?? 4096,
    stream: openai.stream ?? false,
  };

  if (system) {
    result.system = system;
  }
  if (openai.temperature !== undefined) {
    result.temperature = openai.temperature;
  }
  if (openai.top_p !== undefined) {
    result.top_p = openai.top_p;
  }
  if (tools && tools.length > 0) {
    result.tools = tools;
  }
  if (tool_choice) {
    result.tool_choice = tool_choice;
  }
  if (openai.stop) {
    result.stop_sequences = Array.isArray(openai.stop)
      ? openai.stop
      : [openai.stop];
  }

  // An OpenAI-shaped caller has no way to ask for caching: its provider does it
  // automatically from the first token, so the format carries no equivalent of
  // `cache_control`. Translating faithfully therefore produces a request
  // Anthropic caches at 0% on every turn — and a caller that arrives here after
  // its own pool ran dry would burn the replacement quota faster than the one
  // it was spared. Synthesise the breakpoints the caller could not express.
  return applyClaudeRequestCacheBreakpoints(result);
}

/**
 * Convert a non-streaming Claude Messages response to an OpenAI Chat
 * Completions response by bridging through {@link InternalResult}.
 */
export function convertClaudeToOpenAIResponse(
  claude: ClaudeResponse,
  requestModel: string,
): OpenAICompletionResponse {
  const content = claude.content
    .filter((b) => b.type === "text")
    .map((b) => (b as { type: "text"; text: string }).text)
    .join("");

  const toolCalls = claude.content
    .filter((b) => b.type === "tool_use")
    .map((b) => {
      const tu = b as {
        type: "tool_use";
        id: string;
        name: string;
        input: Record<string, unknown>;
      };
      return {
        toolCallId: tu.id,
        toolName: tu.name,
        args: tu.input ?? {},
      };
    });

  const internal: InternalResult = {
    content,
    model: claude.model,
    finishReason: claude.stop_reason ?? "end_turn",
    usage: {
      input: claude.usage.input_tokens,
      output: claude.usage.output_tokens,
      total: claude.usage.input_tokens + claude.usage.output_tokens,
    },
    toolCalls: toolCalls.length > 0 ? toolCalls : undefined,
  };

  return serializeOpenAIResponse(internal, requestModel);
}

/**
 * Create a TransformStream that parses Claude Messages API SSE events from
 * the upstream response and re-emits them as OpenAI Chat Completions SSE
 * frames.
 *
 * Handles the canonical Claude SSE event types:
 *  - message_start       -> emits the opening `role: "assistant"` chunk
 *  - content_block_start -> text block: no-op; tool_use block: emit tool call start
 *  - content_block_delta -> text_delta: emit content delta;
 *                           input_json_delta: emit tool call argument delta
 *  - content_block_stop  -> no-op
 *  - message_delta       -> captures stop_reason and output token usage
 *  - message_stop        -> emits the final `finish_reason` chunk + `[DONE]`
 */
export function createClaudeToOpenAIStreamTransform(
  requestModel: string,
  options: {
    onError?: (message: string) => void;
    /** The caller set `stream_options.include_usage`. */
    usageAsked?: boolean;
  } = {},
): TransformStream<Uint8Array, Uint8Array> {
  const serializer = new OpenAIStreamSerializer(
    requestModel,
    options.usageAsked,
  );
  const encoder = new TextEncoder();
  const decoder = new TextDecoder();
  let buffer = "";

  // Track per-content-block state so we can map Claude's indexed block
  // stream to OpenAI's flat delta stream.
  const blockState = new Map<
    number,
    {
      kind: "text" | "tool_use" | "thinking" | "other";
      toolCallIndex?: number;
    }
  >();

  let stopReason: string | undefined;
  let usage: { input: number; output: number; total: number } | undefined;
  let inputTokens = 0;
  let nextToolCallIndex = 0;
  let finished = false;

  const emit = (
    controller: TransformStreamDefaultController<Uint8Array>,
    gen: Generator<string>,
  ): void => {
    for (const frame of gen) {
      controller.enqueue(encoder.encode(frame));
    }
  };

  const handleEvent = (
    eventName: string,
    dataStr: string,
    controller: TransformStreamDefaultController<Uint8Array>,
  ): void => {
    let data: Record<string, unknown>;
    try {
      data = JSON.parse(dataStr) as Record<string, unknown>;
    } catch {
      return;
    }
    if (finished) {
      return;
    }

    switch (eventName) {
      case "message_start": {
        const message = (data.message ?? {}) as {
          usage?: { input_tokens?: number; output_tokens?: number };
        };
        if (message.usage?.input_tokens !== undefined) {
          inputTokens = message.usage.input_tokens;
        }
        emit(controller, serializer.start());
        return;
      }

      case "content_block_start": {
        const index =
          typeof data.index === "number" ? (data.index as number) : 0;
        const block = (data.content_block ?? {}) as {
          type?: string;
          id?: string;
          name?: string;
        };
        if (block.type === "tool_use") {
          const toolCallIndex = nextToolCallIndex++;
          blockState.set(index, { kind: "tool_use", toolCallIndex });
          emit(
            controller,
            serializer.pushToolCallStart(block.id ?? "", block.name ?? ""),
          );
        } else if (block.type === "text") {
          blockState.set(index, { kind: "text" });
        } else if (block.type === "thinking") {
          blockState.set(index, { kind: "thinking" });
        } else {
          blockState.set(index, { kind: "other" });
        }
        return;
      }

      case "content_block_delta": {
        const index =
          typeof data.index === "number" ? (data.index as number) : 0;
        const delta = (data.delta ?? {}) as {
          type?: string;
          text?: string;
          partial_json?: string;
        };
        const state = blockState.get(index);
        if (!state) {
          return;
        }

        if (delta.type === "text_delta" && state.kind === "text") {
          emit(controller, serializer.pushDelta(delta.text ?? ""));
        } else if (
          delta.type === "input_json_delta" &&
          state.kind === "tool_use" &&
          state.toolCallIndex !== undefined
        ) {
          emit(
            controller,
            serializer.pushToolCallArgDelta(
              state.toolCallIndex,
              delta.partial_json ?? "",
            ),
          );
        }
        // thinking_delta is intentionally dropped — OpenAI has no equivalent.
        return;
      }

      case "content_block_stop": {
        // No-op: OpenAI stream has no per-block close event.
        return;
      }

      case "message_delta": {
        const delta = (data.delta ?? {}) as { stop_reason?: string };
        if (delta.stop_reason) {
          stopReason = delta.stop_reason;
        }
        const u = (data.usage ?? {}) as { output_tokens?: number };
        if (u.output_tokens !== undefined) {
          usage = {
            input: inputTokens,
            output: u.output_tokens,
            total: inputTokens + u.output_tokens,
          };
        }
        return;
      }

      case "message_stop": {
        if (!finished) {
          finished = true;
          emit(controller, serializer.finish(stopReason, usage));
        }
        return;
      }

      case "error": {
        const error = (data.error ?? {}) as { message?: unknown };
        const message =
          typeof error.message === "string"
            ? error.message
            : "Anthropic stream failed";
        finished = true;
        options.onError?.(message);
        emit(controller, serializer.emitError(message));
        controller.terminate();
        return;
      }

      default:
        // ping and unknown events are ignored.
        return;
    }
  };

  // Parse any complete SSE events present in `buffer`, mutating it as events
  // are consumed. Shared between the streaming `transform` and the terminal
  // `flush` (after the decoder is drained) so trailing events aren't lost.
  const drainBufferedEvents = (
    controller: TransformStreamDefaultController<Uint8Array>,
  ): void => {
    // Claude SSE events are separated by blank lines (`\n\n`).
    let sepIdx = buffer.indexOf("\n\n");
    while (sepIdx !== -1) {
      const rawEvent = buffer.slice(0, sepIdx);
      buffer = buffer.slice(sepIdx + 2);

      let eventName = "";
      const dataLines: string[] = [];
      for (const line of rawEvent.split("\n")) {
        if (line.startsWith("event:")) {
          eventName = line.slice(6).trim();
        } else if (line.startsWith("data:")) {
          dataLines.push(line.slice(5).trim());
        }
      }
      if (eventName && dataLines.length > 0) {
        handleEvent(eventName, dataLines.join("\n"), controller);
      }
      sepIdx = buffer.indexOf("\n\n");
    }
  };

  return new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      buffer += decoder.decode(chunk, { stream: true });
      drainBufferedEvents(controller);
    },

    flush(controller) {
      // Drain any bytes still held inside the TextDecoder, then re-run the
      // event parser so a complete trailing event that arrived without a
      // closing `\n\n` is not silently lost.
      buffer += decoder.decode();
      drainBufferedEvents(controller);

      // Closing without message_stop is an interrupted stream, not success.
      if (!finished) {
        finished = true;
        const message = "Anthropic stream ended before message_stop";
        options.onError?.(message);
        emit(controller, serializer.emitError(message));
      }
    },
  });
}
