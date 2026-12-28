/**
 * Shared OpenAI chat-completions wire-format helpers used by providers that
 * talk to an OpenAI-shaped /chat/completions endpoint (openai-compatible,
 * litellm, groq, perplexity, xai, fireworks, togetherAi, cohere, cloudflare,
 * huggingFace, llamaCpp, lmStudio, deepseek, nvidiaNim, and openAI itself).
 *
 * Everything in this module is provider-agnostic: pure functions that convert
 * between NeuroLink-shaped values and the OpenAI wire format, plus the SSE
 * parser + queue primitives a streaming provider needs. Provider classes own
 * their own orchestration (executeStream + runStreamLoop) for now — that
 * extraction is a follow-up PR.
 *
 * Nothing here imports from "ai" or "@ai-sdk/*". The whole point of this
 * module is to be the native replacement for the AI SDK's OpenAI wrapper.
 */

import { createParser, type EventSourceMessage } from "eventsource-parser";
import type {
  OpenAICompatBuildBodyArgs,
  OpenAICompatChatMessage,
  OpenAICompatChatRequest,
  OpenAICompatChatStreamChunk,
  OpenAICompatChatTool,
  OpenAICompatErrorBody,
  OpenAICompatMessage,
  OpenAICompatMessageContent,
  OpenAICompatResponseFormat,
  OpenAICompatSSEResult,
  OpenAICompatToolCallWire,
  OpenAICompatToolChoiceWire,
  OpenAICompatUsage,
  OpenAIResponsesTurn,
  OpenAICompatV3CallToolChoice,
  OpenAICompatV3CallTools,
  DeferredUsage,
  Tool,
} from "../types/index.js";
import { ErrorCategory, ErrorSeverity } from "../constants/enums.js";
import { NeuroLinkError } from "../utils/errorHandling.js";
import { logger } from "../utils/logger.js";
import {
  compileToolNameRules,
  getToolChoiceMap,
  getToolNameRules,
  translateToolChoice,
} from "./rules/toolRules.js";
import { resolveSamplingParams } from "../models/modelRegistry.js";
import {
  convertZodToJsonSchema,
  normalizeWireToolSchema,
} from "../utils/schemaConversion.js";
import {
  estimateTokens,
  IMAGE_TOKEN_ESTIMATE,
  TOKENS_PER_MESSAGE,
} from "../utils/tokenEstimation.js";
import { inModelFamily } from "./rules/modelFamilies.js";
import { toWireParams } from "./rules/requestFields.js";
import { ownedPrefix } from "../utils/ownedString.js";
import { rememberReceivedMessage } from "../utils/errorClassifier.js";
import { redactUrlSecrets } from "../utils/logSanitize.js";

export const stripTrailingSlash = (s: string): string => s.replace(/\/+$/, "");

// OpenAI-compatible wire tool names (openai-chat.json `toolNames`). MCP
// servers can register names outside that alphabet (dots, colons, spaces);
// sent verbatim they make backends reject the tools block or emit tool_calls
// that no longer match the registry.
const WIRE_TOOL_NAMES = compileToolNameRules(getToolNameRules("openai-chat"));
const CHAT_TOOL_CHOICE = getToolChoiceMap("openai-chat", "neurolink");
const V3_TOOL_CHOICE = getToolChoiceMap("openai-chat", "v3");

/**
 * Build a bijective original ↔ wire tool-name map. Returns undefined when
 * every name is already wire-valid and unreserved (the common case — the
 * wire then uses original names untouched and callers skip all mapping).
 * Sanitized names that collide get a deterministic numeric suffix so the
 * map stays invertible.
 *
 * `reservedWireNames` seeds the collision set with wire names already
 * declared in the request — a mid-turn discovery refresh maps only the
 * newly hydrated subset, and without seeding a hydrated name (sanitized OR
 * wire-valid) could reuse a wire name an earlier tool already claimed,
 * making the reverse mapping ambiguous.
 */
export const buildWireToolNameMaps = (
  names: readonly string[],
  reservedWireNames?: ReadonlySet<string>,
):
  | { toWire: Map<string, string>; fromWire: Map<string, string> }
  | undefined => {
  if (
    names.every(
      (name) => WIRE_TOOL_NAMES.isValid(name) && !reservedWireNames?.has(name),
    )
  ) {
    return undefined;
  }
  const toWire = new Map<string, string>();
  const fromWire = new Map<string, string>();
  for (const name of names) {
    const wire = WIRE_TOOL_NAMES.unique(
      WIRE_TOOL_NAMES.sanitize(name),
      (candidate) =>
        fromWire.has(candidate) || !!reservedWireNames?.has(candidate),
    );
    toWire.set(name, wire);
    fromWire.set(wire, name);
  }
  return { toWire, fromWire };
};

/**
 * Wire names for tools a middleware declared, beside the `taken` ones. A name
 * that is already wire-safe and free keeps it, so only a name that is not can
 * be given a suffix.
 */
export const buildAddedToolNameMaps = (
  names: readonly string[],
  taken: ReadonlySet<string>,
): ReturnType<typeof buildWireToolNameMaps> => {
  const kept = new Set(
    names.filter((name) => WIRE_TOOL_NAMES.isValid(name) && !taken.has(name)),
  );
  return buildWireToolNameMaps(
    names.filter((name) => !kept.has(name)),
    new Set([...taken, ...kept]),
  );
};

/**
 * Estimate the input-token cost of a fully-built wire request (messages +
 * tool definitions). Used by the per-request max_tokens fit against a
 * RUNTIME-DISCOVERED context window — deliberately the same char-based
 * estimator the budget pipeline uses, so both layers agree.
 *
 * Image parts are billed at the flat IMAGE_TOKEN_ESTIMATE, never by the length
 * of their base64 data URL: a PDF rendered to 10 page images otherwise
 * stringifies to ~1.2M "tokens" and is rejected before it is ever sent.
 *
 * Reasoning items a message carries are charged only when `replaysReasoning`
 * says the request goes to /responses; Chat Completions does not send them.
 */
export const estimateWireTokens = (
  messages: ReadonlyArray<OpenAICompatChatMessage>,
  tools: OpenAICompatChatTool[] | undefined,
  provider?: string,
  replaysReasoning = false,
): number => {
  let total = 0;
  for (const message of messages) {
    if (Array.isArray(message.content)) {
      for (const part of message.content) {
        total +=
          part.type === "image_url"
            ? IMAGE_TOKEN_ESTIMATE
            : estimateTokens(part.text, provider);
      }
      total += TOKENS_PER_MESSAGE;
    } else {
      const content =
        typeof message.content === "string"
          ? message.content
          : safeStringify(message.content);
      total += estimateTokens(content, provider) + TOKENS_PER_MESSAGE;
    }
    // tool_calls only exists on the assistant variant of the message union.
    const toolCalls = (message as { tool_calls?: unknown }).tool_calls;
    if (toolCalls) {
      total += estimateTokens(safeStringify(toolCalls), provider);
    }
    const reasoning = (message as { reasoning_content?: string })
      .reasoning_content;
    if (reasoning) {
      total += estimateTokens(reasoning, provider);
    }
    const carried = replaysReasoning ? carriedReasoningText(message) : "";
    if (carried) {
      total += estimateTokens(carried, provider);
    }
  }
  if (tools && tools.length > 0) {
    total += estimateTokens(safeStringify(tools), provider);
  }
  return total;
};

export const safeStringify = (value: unknown): string => {
  try {
    return JSON.stringify(value ?? "");
  } catch {
    return String(value ?? "");
  }
};

export const stringifyToolInput = (input: unknown): string => {
  if (typeof input === "string") {
    return input;
  }
  try {
    return JSON.stringify(input ?? {});
  } catch {
    return "{}";
  }
};

// V3 tool-result `output` is a tagged union ({type:"text"|"json"|...}).
// Serialize each variant the way an OpenAI-compatible endpoint expects
// to read it as the `content` of a `role: "tool"` message.
export const stringifyToolOutput = (output: unknown): string => {
  if (output === null || output === undefined) {
    return "";
  }
  if (typeof output === "string") {
    return output;
  }
  if (typeof output !== "object") {
    return String(output);
  }
  const o = output as {
    type?: string;
    value?: unknown;
    reason?: string;
  };
  switch (o.type) {
    case "text":
      return typeof o.value === "string" ? o.value : safeStringify(o.value);
    case "json":
      return safeStringify(o.value);
    case "execution-denied":
      return `Tool execution denied${o.reason ? `: ${o.reason}` : ""}`;
    case "error-text":
      return typeof o.value === "string" ? o.value : safeStringify(o.value);
    case "error-json":
      return safeStringify(o.value);
    case "content":
      if (Array.isArray(o.value)) {
        return o.value
          .map((p: unknown) => {
            if (
              p &&
              typeof p === "object" &&
              (p as { type?: string }).type === "text"
            ) {
              return String((p as { text?: string }).text ?? "");
            }
            return "";
          })
          .filter((s) => s.length > 0)
          .join("\n");
      }
      return "";
    default:
      return safeStringify(output);
  }
};

const BASE64_ALPHABET =
  "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

/**
 * The image type that untyped base64 text names by how it starts. Only JPEG,
 * GIF and WebP are recognised; anything else is labelled PNG, as all untyped
 * image data was before. The text is compared as it is, never decoded: text
 * that does not start with the image (leading white space, say) is PNG too.
 */
const untypedBase64MediaType = (base64: string): string => {
  // FF D8 FF
  if (base64.startsWith("/9j/")) {
    return "image/jpeg";
  }
  // "GIF8"
  if (base64.startsWith("R0lGOD")) {
    return "image/gif";
  }
  // "RIFF", four size bytes, "WEBP". Characters 5 to 10 carry the size, but
  // the fifth also holds the end of the last "F" and the tenth the start of
  // the "W", so each is held to the values those bits allow.
  if (
    base64.startsWith("UklGR") &&
    /^[g-v]$/.test(base64.charAt(5)) &&
    BASE64_ALPHABET.indexOf(base64.charAt(10)) % 4 === 1 &&
    base64.slice(11, 16) === "XRUJQ"
  ) {
    return "image/webp";
  }
  return "image/png";
};

/** The same, for untyped image bytes. */
const untypedBytesMediaType = (bytes: Uint8Array): string => {
  const at = (offset: number, ...expected: number[]): boolean =>
    expected.every((byte, index) => bytes[offset + index] === byte);
  if (at(0, 0xff, 0xd8, 0xff)) {
    return "image/jpeg";
  }
  if (at(0, 0x47, 0x49, 0x46, 0x38)) {
    return "image/gif";
  }
  if (at(0, 0x52, 0x49, 0x46, 0x46) && at(8, 0x57, 0x45, 0x42, 0x50)) {
    return "image/webp";
  }
  return "image/png";
};

export const imageDataToURL = (
  data: unknown,
  mediaType?: string,
): string | undefined => {
  const given = mediaType && mediaType.includes("/") ? mediaType : undefined;
  if (typeof data === "string") {
    if (data.startsWith("data:") || /^https?:\/\//i.test(data)) {
      return data;
    }
    return `data:${given ?? untypedBase64MediaType(data)};base64,${data}`;
  }
  if (data instanceof URL) {
    return data.toString();
  }
  if (data instanceof Uint8Array) {
    const mime = given ?? untypedBytesMediaType(data);
    return `data:${mime};base64,${Buffer.from(data).toString("base64")}`;
  }
  return undefined;
};

export const convertContentForOpenAI = (
  content: unknown,
): string | OpenAICompatMessageContent[] => {
  if (typeof content === "string") {
    return content;
  }
  if (!Array.isArray(content)) {
    return safeStringify(content);
  }
  const out: OpenAICompatMessageContent[] = [];
  for (const part of content) {
    if (typeof part === "string") {
      out.push({ type: "text", text: part });
      continue;
    }
    if (!part || typeof part !== "object") {
      continue;
    }
    const p = part as { type?: string };
    if (p.type === "text") {
      out.push({
        type: "text",
        text: (part as { text?: string }).text ?? "",
      });
    } else if (p.type === "image" || p.type === "image_url") {
      // A wire image part (`image_url.url`) converts to itself, so a
      // conversation already in wire shape survives a second conversion.
      const data =
        (part as { image?: unknown; data?: unknown; url?: unknown }).image ??
        (part as { data?: unknown }).data ??
        (part as { url?: unknown }).url ??
        (part as { image_url?: { url?: unknown } }).image_url?.url;
      // ImagePart carries the resolved format as `mediaType` (MessageBuilder
      // canonicalizes to it); `mimeType` is accepted for parts that bypass
      // that normalization. Without this, a raw base64 payload (as opposed to
      // an already-labelled data: URI) always fell back to imageDataToURL's
      // hardcoded "image/png" default, mislabeling real JPEG/WebP/etc bytes.
      const mediaType =
        (part as { mediaType?: string }).mediaType ??
        (part as { mimeType?: string }).mimeType;
      const url = imageDataToURL(data, mediaType);
      if (url) {
        out.push({ type: "image_url", image_url: { url } });
      }
    } else if (p.type === "file") {
      // ai@6 delivers images as FILE parts ({type:"file", mediaType, data}),
      // not "image" parts. The hand-rolled client that replaced
      // @ai-sdk/openai-compatible only handled "image"/"image_url", so every
      // image reaching a catalog provider was silently dropped — the wire
      // carried a text-only message (found live on sambanova/gemma-4-31B-it,
      // 2026-08-28; affected xai vision too). Non-image file parts are still
      // skipped: the OpenAI chat wire format has no generic file slot.
      const fp = part as { mediaType?: string; data?: unknown };
      if (fp.mediaType?.startsWith("image/")) {
        const url = imageDataToURL(fp.data, fp.mediaType);
        if (url) {
          out.push({ type: "image_url", image_url: { url } });
        }
      }
    }
  }
  if (out.length === 1 && out[0].type === "text") {
    return out[0].text;
  }
  return out;
};

/**
 * The inverse of `messageBuilderToOpenAI` for the messages the stream loop
 * builds: wire messages back to the prompt shape model middleware reads
 * (tool-call arguments stay the raw string, tool names return to their
 * registry names, and a tool result carries the name of its call, as V3
 * requires).
 */
export const openAIToMessageBuilder = (
  messages: ReadonlyArray<OpenAICompatChatMessage>,
  toolNameFromWire?: ReadonlyMap<string, string>,
  // generate()'s middleware saw each tool's own return value on the native
  // path, not the string the wire carries. When given, a tool message found
  // here (by identity) is shown as that value; any other, such as a preview
  // the context guard put in place of a large result, is shown as its text.
  toolOutputs?: Pick<WeakMap<object, unknown>, "has" | "get">,
): OpenAICompatMessage[] => {
  const callNames = new Map<string, string>();
  const userParts = (
    content: string | OpenAICompatMessageContent[],
  ): unknown =>
    typeof content === "string"
      ? content
      : content.map((part) => {
          if (part.type === "text") {
            return { type: "text", text: part.text };
          }
          // A data: URL names its own media type; middleware that branches
          // on an image's type reads it from `mediaType`, as it did on the
          // pre-wire prompt. A remote URL carries none on the wire.
          const url = part.image_url.url;
          const mediaType = /^data:([^;,]+)[;,]/i.exec(url)?.[1];
          // A base64 image is shown as its payload, as the pre-wire prompt
          // showed it, so a middleware can decode `image` directly. Only when
          // putting the prefix back gives this exact URL again: anything
          // else (parameters, another encoding) stays as it is on the wire.
          // So does a payload with white space where its type is read from
          // (the first sixteen characters): the type could not be read back
          // from how it starts if the part lost its label.
          const prefix = `data:${mediaType};base64,`;
          if (mediaType && url.startsWith(prefix)) {
            const image = url.slice(prefix.length);
            if (
              !/\s/.test(image.slice(0, 16)) &&
              imageDataToURL(image, mediaType) === url
            ) {
              return { type: "image", image, mediaType };
            }
          }
          return {
            type: "image",
            image: url,
            ...(mediaType ? { mediaType } : {}),
          };
        });
  const out: OpenAICompatMessage[] = [];
  for (const msg of messages) {
    switch (msg.role) {
      case "system":
        out.push({
          role: "system",
          content:
            typeof msg.content === "string"
              ? msg.content
              : msg.content
                  .map((part) => (part.type === "text" ? part.text : ""))
                  .join(""),
        });
        break;
      case "user":
        out.push({ role: "user", content: userParts(msg.content) });
        break;
      case "assistant": {
        const parts: unknown[] = [];
        const reasoningText =
          msg.reasoning_content ||
          (msg as { [KEPT_REASONING]?: string })[KEPT_REASONING];
        if (reasoningText) {
          parts.push({ type: "reasoning", text: reasoningText });
        }
        if (typeof msg.content === "string") {
          parts.push({ type: "text", text: msg.content });
        } else if (Array.isArray(msg.content)) {
          for (const part of msg.content) {
            if (part.type === "text") {
              parts.push({ type: "text", text: part.text });
            }
          }
        }
        for (const call of msg.tool_calls ?? []) {
          const toolName =
            toolNameFromWire?.get(call.function.name) ?? call.function.name;
          callNames.set(call.id, toolName);
          parts.push({
            type: "tool-call",
            toolCallId: call.id,
            toolName,
            input: call.function.arguments,
          });
        }
        out.push({ role: "assistant", content: parts });
        break;
      }
      case "tool":
        out.push({
          role: "tool",
          content: [
            {
              type: "tool-result",
              toolCallId: msg.tool_call_id,
              toolName: callNames.get(msg.tool_call_id) ?? "",
              // A copy of the tool's own output, in its own types (a Date
              // stays a Date; `null` stays `null`), so an edit a middleware
              // makes cannot reach the execution record; a value that cannot
              // be copied keeps the wire text the provider was sent.
              output: copyOutput(
                toolOutputs?.get(msg),
                toolOutputs?.has(msg) ?? false,
                msg.content,
              ),
            },
          ],
        });
        break;
    }
  }
  return out;
};

/**
 * Reasoning a history message keeps for generate() middleware when the
 * provider does not take `reasoning_content` back: a symbol key, so it never
 * reaches the wire body.
 */
export const KEPT_REASONING = Symbol("neurolink.keptReasoning");

/**
 * The Responses API turn a history message carries: a symbol, so it survives
 * the engine copying its messages and never serializes into a Chat
 * Completions body.
 */
export const RESPONSES_TURN = Symbol("neurolink.responsesTurn");

/** The reasoning items a message will replay, as text to estimate; or "". */
export const carriedReasoningText = (
  message: OpenAICompatChatMessage,
): string => {
  const turn = Reflect.get(message, RESPONSES_TURN) as
    | OpenAIResponsesTurn
    | undefined;
  const items = turn?.items.filter((entry) => entry.type === "reasoning") ?? [];
  return items.length > 0 ? safeStringify(items) : "";
};

/**
 * Whether structuredClone can copy the value faithfully: primitives, arrays,
 * plain objects, dates, byte arrays and Maps and Sets of those. Shared memory,
 * a function or a class instance below the top level is not one.
 */
function isPlainData(
  value: unknown,
  path = new Set<unknown>(),
  plainNodes = new Set<unknown>(),
): boolean {
  if (value === null || typeof value !== "object") {
    return typeof value !== "function" && typeof value !== "symbol";
  }
  if (value instanceof Date) {
    return true;
  }
  if (ArrayBuffer.isView(value)) {
    return !(
      typeof SharedArrayBuffer !== "undefined" &&
      value.buffer instanceof SharedArrayBuffer
    );
  }
  const proto = Object.getPrototypeOf(value);
  if (
    !Array.isArray(value) &&
    !(value instanceof Map) &&
    !(value instanceof Set) &&
    proto !== Object.prototype &&
    proto !== null
  ) {
    return false;
  }
  // A node already found plain is not scanned again, so a graph that shares
  // children costs its size, not the number of paths through it.
  if (plainNodes.has(value)) {
    return true;
  }
  if (path.has(value)) {
    return false;
  }
  path.add(value);
  const items =
    value instanceof Map
      ? [...value.keys(), ...value.values()]
      : value instanceof Set
        ? [...value]
        : Object.values(value);
  const plain = items.every((item) => isPlainData(item, path, plainNodes));
  path.delete(value);
  if (plain) {
    plainNodes.add(value);
  }
  return plain;
}

/** JSON.stringify visits a shared child once per path: a copy that costs more stands no more. */
export const MAX_COPY_VISITS = 200_000;

function serializesWithinBudget(value: unknown): boolean {
  let visits = 0;
  return (
    JSON.stringify(value, (_key, item) => {
      if (++visits > MAX_COPY_VISITS) {
        throw new RangeError("tool output copy over budget");
      }
      return item;
    }) !== undefined
  );
}

/**
 * A copy of a tool's output, or its recorded wire text when it has no faithful
 * copy to give: the copy stands only when it serialises to that text (a
 * toJSON(), a getter, a bigint, a cycle, shared memory or a shared object a
 * later tool changed keep the text). A class instance gets the text too, so a
 * middleware cannot edit the recorded output. A recorded `undefined` stays one.
 */
function copyOutput(value: unknown, present: boolean, recorded: string) {
  const wire = { type: "text", value: recorded };
  if (!present) {
    return wire;
  }
  try {
    if (!isPlainData(value)) {
      return wire;
    }
    // structuredClone turns a Buffer into a plain Uint8Array.
    const copy =
      typeof Buffer !== "undefined" && Buffer.isBuffer(value)
        ? Buffer.from(value)
        : structuredClone(value);
    return (copy === undefined || serializesWithinBudget(copy)) &&
      stringifyToolOutput(copy) === recorded
      ? copy
      : wire;
  } catch {
    return wire;
  }
}

export const messageBuilderToOpenAI = (
  messages: ReadonlyArray<OpenAICompatMessage>,
  toolNameToWire?: Map<string, string>,
  replayReasoning = false,
  toolOrigins?: WeakMap<object, Record<string, unknown>>,
): OpenAICompatChatMessage[] => {
  const out: OpenAICompatChatMessage[] = [];
  for (const msg of messages) {
    switch (msg.role) {
      case "system":
        out.push({
          role: "system",
          content:
            typeof msg.content === "string"
              ? msg.content
              : safeStringify(msg.content),
        });
        break;
      case "user":
        out.push({
          role: "user",
          content: convertContentForOpenAI(msg.content),
        });
        break;
      case "assistant": {
        const parts = Array.isArray(msg.content) ? msg.content : [msg.content];
        const text: OpenAICompatMessageContent[] = [];
        const toolCalls: OpenAICompatToolCallWire[] = [];
        const reasoning: string[] = [];
        for (const part of parts) {
          if (part && typeof part === "object") {
            const p = part as { type?: string };
            if (p.type === "reasoning") {
              reasoning.push((part as { text?: string }).text ?? "");
            } else if (p.type === "text") {
              text.push({
                type: "text",
                text: (part as { text?: string }).text ?? "",
              });
            } else if (p.type === "tool-call") {
              const tc = part as {
                toolCallId?: string;
                toolName?: string;
                input?: unknown;
                rawArguments?: string;
              };
              // History tool-call names must match the wire `tools` block —
              // forward-map when a wire-name map is in effect.
              const historyName = tc.toolName ?? "";
              toolCalls.push({
                id: tc.toolCallId ?? "",
                type: "function",
                function: {
                  name: toolNameToWire?.get(historyName) ?? historyName,
                  arguments: tc.rawArguments?.trim()
                    ? tc.rawArguments
                    : stringifyToolInput(tc.input),
                },
              });
            }
          } else if (typeof part === "string") {
            text.push({ type: "text", text: part });
          }
        }
        const flat =
          text.length === 0
            ? null
            : text.length === 1 && text[0].type === "text"
              ? text[0].text
              : text;
        const reasoningContent = replayReasoning ? reasoning.join("") : "";
        const assistant: OpenAICompatChatMessage = {
          role: "assistant",
          content: flat,
          ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
          ...(reasoningContent ? { reasoning_content: reasoningContent } : {}),
        };
        // Reasoning not replayed stays for middleware, off the wire.
        if (!replayReasoning && reasoning.length > 0) {
          Object.defineProperty(assistant, KEPT_REASONING, {
            value: reasoning.join(""),
            enumerable: true,
          });
        }
        out.push(assistant);
        break;
      }
      case "tool": {
        // V3 tool messages carry `{ toolCallId, output }` per content[] entry,
        // not at the top-level. Emit one OpenAI `role: "tool"` message per
        // tool-result part so the model can correlate by tool_call_id.
        if (Array.isArray(msg.content)) {
          for (const part of msg.content) {
            if (!part || typeof part !== "object") {
              continue;
            }
            const p = part as {
              type?: string;
              toolCallId?: string;
              output?: unknown;
            };
            if (p.type === "tool-result") {
              const message: OpenAICompatChatMessage = {
                role: "tool",
                tool_call_id: p.toolCallId ?? "",
                content: stringifyToolOutput(p.output),
              };
              const source = toolOrigins?.get(part);
              if (source) {
                toolOrigins?.set(message, source);
              }
              out.push(message);
            }
          }
        } else if (typeof msg.content === "string") {
          out.push({
            role: "tool",
            tool_call_id: msg.toolCallId ?? "",
            content: msg.content,
          });
        }
        break;
      }
    }
  }
  return out;
};

/** A tool schema's lazy (function) form, evaluated. */
const resolveLazySchema = (schema: unknown): unknown =>
  typeof schema === "function" ? resolveLazySchema(schema()) : schema;

export const buildToolsForOpenAI = (
  tools: Record<string, Tool>,
  toolNameToWire?: Map<string, string>,
): OpenAICompatChatTool[] | undefined => {
  const entries = Object.entries(tools);
  if (entries.length === 0) {
    return undefined;
  }
  const out: OpenAICompatChatTool[] = [];
  for (const [name, tool] of entries) {
    const t = tool as {
      description?: string;
      inputSchema?: unknown;
      parameters?: unknown;
      strict?: boolean;
    };
    const rawSchema = t.inputSchema ?? t.parameters;
    // tool.inputSchema may be a Zod schema, an AI SDK jsonSchema() wrapper,
    // or plain JSON Schema — convertZodToJsonSchema normalizes all three.
    // Sending raw Zod internals (with `_def`) gets rejected by most
    // OpenAI-compatible endpoints. normalizeWireToolSchema then strips
    // $schema/$defs indirection that proxied backends render into chat
    // templates verbatim (degrading argument generation).
    // A lazy (function) schema is evaluated first, as generate() always did;
    // a factory that throws declares the tool with no arguments.
    let parameters = { type: "object", properties: {} } as never;
    if (rawSchema) {
      try {
        parameters = normalizeWireToolSchema(
          convertZodToJsonSchema(resolveLazySchema(rawSchema) as never),
        ) as never;
      } catch (error) {
        logger.warn(
          `[openaiChatCompletions] input schema of tool "${name}" could not be resolved; declaring it with an empty object schema`,
          { error: error instanceof Error ? error.message : String(error) },
        );
      }
    }
    out.push({
      type: "function",
      function: {
        name: toolNameToWire?.get(name) ?? name,
        ...(t.description ? { description: t.description } : {}),
        parameters,
        ...(t.strict !== undefined ? { strict: t.strict } : {}),
      },
    });
  }
  return out;
};

// V3 → OpenAI conversion helpers used by the non-streaming `doGenerate`
// path that BaseProvider's `generate()` still drives via the AI SDK's
// `generateText`. The streaming path doesn't need these — it consumes
// NeuroLink-shaped options directly.

export const v3ToolsToOpenAI = (
  tools: OpenAICompatV3CallTools | undefined,
  toolNameToWire?: Map<string, string>,
): OpenAICompatChatTool[] | undefined => {
  if (!tools || tools.length === 0) {
    return undefined;
  }
  const out: OpenAICompatChatTool[] = [];
  for (const t of tools) {
    if (t.type === "function") {
      out.push({
        type: "function",
        function: {
          name: toolNameToWire?.get(t.name) ?? t.name,
          ...(t.description ? { description: t.description } : {}),
          // The AI SDK serializes inputSchema to JSON Schema before
          // doGenerate; normalize the wire form ($ref/$defs inlining,
          // annotation stripping, nullable collapse) for proxied backends.
          parameters: normalizeWireToolSchema(t.inputSchema),
          ...(t.strict !== undefined ? { strict: t.strict } : {}),
        },
      });
    }
    // provider-defined V3 tools are silently dropped here — they have no
    // OpenAI chat-completions equivalent.
  }
  return out.length > 0 ? out : undefined;
};

export const v3ToolChoiceToOpenAI = (
  choice: OpenAICompatV3CallToolChoice,
  toolNameToWire?: Map<string, string>,
): OpenAICompatToolChoiceWire | undefined =>
  translateToolChoice(
    V3_TOOL_CHOICE,
    choice,
    (name) => toolNameToWire?.get(name) ?? name,
  ) as OpenAICompatToolChoiceWire | undefined;

/**
 * OpenAI's strict structured-output mode rejects a schema unless every object
 * node carries `additionalProperties: false` AND lists every one of its
 * properties in `required` — recursively, including through array `items`.
 * A plain JSON Schema satisfies neither, so sending one with `strict: true`
 * fails the request outright rather than degrading.
 *
 * Adding `additionalProperties: false` is safe: it forbids keys the caller
 * never asked for, which strict mode would forbid anyway. Filling in
 * `required` is NOT safe — it would silently make the caller's optional
 * fields mandatory. So when a schema still has optional properties after
 * normalisation, the request drops to `strict: false`, which OpenAI accepts
 * and which honours optionality. Callers whose schemas are already strict-
 * compatible keep the stronger guarantee.
 */
// `properties` and `$defs` are MAPS of schemas, not schemas — recursing into
// them as if they were nodes silently skips every child, which is exactly the
// bug that let a nested object through without `additionalProperties: false`.
const SCHEMA_MAPS = [
  "properties",
  "patternProperties",
  "$defs",
  "definitions",
] as const;
const SCHEMA_NODES = [
  "items",
  "prefixItems",
  "anyOf",
  "oneOf",
  "allOf",
  "not",
  "then",
  "else",
] as const;

// OpenAI's strict mode does not accept these keywords. A schema
// carrying one cannot be sent with `strict: true` at all, so it is not merely
// "not yet normalised" — it must drop to non-strict, where the schema is
// honoured as written.
const STRICT_UNSUPPORTED = [
  "allOf",
  "oneOf",
  "not",
  "if",
  "then",
  "else",
  "dependentRequired",
  "dependentSchemas",
  "patternProperties",
  "uniqueItems",
  "prefixItems",
] as const;

const mapValues = (
  obj: unknown,
  fn: (v: unknown) => unknown,
): Record<string, unknown> =>
  Object.fromEntries(
    Object.entries((obj ?? {}) as Record<string, unknown>).map(([k, v]) => [
      k,
      fn(v),
    ]),
  );

const withClosedObjects = (node: unknown): unknown => {
  if (Array.isArray(node)) {
    return node.map(withClosedObjects);
  }
  if (!node || typeof node !== "object") {
    return node;
  }
  const next: Record<string, unknown> = {
    ...(node as Record<string, unknown>),
  };
  for (const key of SCHEMA_MAPS) {
    if (key in next) {
      next[key] = mapValues(next[key], withClosedObjects);
    }
  }
  for (const key of SCHEMA_NODES) {
    if (key in next) {
      next[key] = withClosedObjects(next[key]);
    }
  }
  // A schema-valued `additionalProperties` is itself a schema (the index/value
  // pattern) and its nested objects need closing too. A boolean one is a flag
  // and must be left exactly as the caller wrote it.
  if (
    next.additionalProperties &&
    typeof next.additionalProperties === "object"
  ) {
    next.additionalProperties = withClosedObjects(next.additionalProperties);
  } else if (next.type === "object" && !("additionalProperties" in next)) {
    // Closed whether or not it declares `properties`: strict mode requires the
    // key on EVERY object, including an empty one.
    next.additionalProperties = false;
  }
  return next;
};

/**
 * True when the schema can legally be sent with `strict: true`: every object
 * node lists all of its properties as required, every object is closed, and
 * no unsupported keyword or tuple-valued items appears anywhere.
 *
 * Deliberately conservative — a false negative costs only the stronger
 * guarantee, while a false positive costs the whole request.
 */
const satisfiesStrictRequired = (node: unknown): boolean => {
  if (Array.isArray(node)) {
    return node.every(satisfiesStrictRequired);
  }
  if (!node || typeof node !== "object") {
    return true;
  }
  const rec = node as Record<string, unknown>;
  if (STRICT_UNSUPPORTED.some((k) => k in rec)) {
    return false;
  }
  // Draft-07 tuples have an items array; strict mode accepts one items schema.
  if (Array.isArray(rec.items)) {
    return false;
  }
  if (rec.type === "object") {
    if (rec.additionalProperties !== false) {
      return false;
    }
    const names = Object.keys(
      (rec.properties ?? {}) as Record<string, unknown>,
    );
    const required = Array.isArray(rec.required)
      ? (rec.required as unknown[])
      : [];
    if (names.some((n) => !required.includes(n))) {
      return false;
    }
  }
  const mapsOk = SCHEMA_MAPS.filter((k) => k in rec).every((k) =>
    Object.values((rec[k] ?? {}) as Record<string, unknown>).every(
      satisfiesStrictRequired,
    ),
  );
  const nodesOk = SCHEMA_NODES.filter((k) => k in rec).every((k) =>
    satisfiesStrictRequired(rec[k]),
  );
  return mapsOk && nodesOk;
};

const hasObjectRoot = (schema: Record<string, unknown>): boolean =>
  schema.type === "object" && !("anyOf" in schema) && !("oneOf" in schema);

const isStrictLegal = (schema: Record<string, unknown>): boolean =>
  hasObjectRoot(schema) && satisfiesStrictRequired(schema);

export const v3ResponseFormatToOpenAI = (rf: {
  type: "text" | "json";
  schema?: Record<string, unknown>;
  name?: string;
  description?: string;
}): OpenAICompatResponseFormat | undefined => {
  if (rf.type === "text") {
    return { type: "text" };
  }
  if (!rf.schema) {
    return { type: "json_object" };
  }
  // Mutate as little as possible (root must be an object, without anyOf/oneOf):
  //
  //   1. already strict-legal  -> send it UNTOUCHED with strict: true
  //   2. legal once closed     -> send the closed copy with strict: true
  //   3. neither               -> send it UNTOUCHED with strict: false
  //
  // Case 3 is why closure is not applied unconditionally. Non-strict mode
  // honours the schema exactly as written, so injecting
  // `additionalProperties: false` there would silently change the caller's
  // contract — and for a composition it can make the schema unsatisfiable:
  // closing two `allOf` members that declare different properties leaves no
  // object able to satisfy both. Leaving case 3 untouched also means
  // non-OpenAI endpoints in this family, which may not implement OpenAI's
  // strict contract at all, see exactly the schema the caller wrote.
  //
  // Case 1 matters for parity: a Zod schema whose properties are all required
  // already converts to a strict-legal shape, so it goes out byte-identical to
  // what it did before this change.
  const original = rf.schema;
  const closed = withClosedObjects(original) as Record<string, unknown>;
  const schema = isStrictLegal(original)
    ? original
    : isStrictLegal(closed)
      ? closed
      : original;
  return {
    type: "json_schema",
    json_schema: {
      name: rf.name ?? "response",
      schema: schema as never,
      ...(rf.description ? { description: rf.description } : {}),
      strict: isStrictLegal(schema),
    },
  };
};

/** The choice keeps its tool's registry name; the step loop maps it to the wire name. */
export const mapNeuroLinkToolChoice = (
  choice: unknown,
): OpenAICompatToolChoiceWire | undefined =>
  translateToolChoice(CHAT_TOOL_CHOICE, choice, (name) => name) as
    | OpenAICompatToolChoiceWire
    | undefined;

// OpenAI-compatible endpoints (OpenAI, DeepSeek, …) reject
// `response_format: { type: "json_object" }` unless the literal word "json"
// appears somewhere in the messages. The `@ai-sdk/openai-compatible` wrapper
// this client replaced injected that instruction for us; the native client
// must do the same or json_object requests 400.
export const messagesContainJsonWord = (
  messages: ReadonlyArray<OpenAICompatChatMessage>,
): boolean =>
  messages.some((m) => {
    const c = m.content;
    if (typeof c === "string") {
      return /\bjson\b/i.test(c);
    }
    if (Array.isArray(c)) {
      return c.some(
        (part) =>
          typeof (part as { text?: unknown })?.text === "string" &&
          /\bjson\b/i.test((part as { text: string }).text),
      );
    }
    return false;
  });

// Prepends a minimal JSON-instruction system message to the FINAL wire body
// when json_object mode is requested and its messages don't already mention
// "json". Operates on the post-`adjustRequestBody` body so the guard reflects
// whatever a subclass left on the wire (response_format/messages it may have
// rewritten), not an intermediate state. No-op otherwise.
export const ensureJsonWordInBody = (
  body: OpenAICompatChatRequest,
): OpenAICompatChatRequest =>
  body.response_format?.type === "json_object" &&
  !messagesContainJsonWord(body.messages)
    ? {
        ...body,
        messages: [
          {
            role: "system",
            content:
              "Respond with valid JSON only — no prose, no markdown fencing.",
          },
          ...body.messages,
        ],
      }
    : body;

// Reasoning-class OpenAI models (o-series, gpt-5+) reject `max_tokens` and
// require `max_completion_tokens` (model-families.json maxCompletionTokens).
// Only the Azure provider uses this to rename the field on the wire body;
// third-party OpenAI-compatible endpoints keep `max_tokens`, so it is opt-in
// per provider, never applied by default.
export const requiresMaxCompletionTokens = (modelId: string): boolean =>
  inModelFamily("maxCompletionTokens", modelId.replace(/^.*\//, ""));

export const buildBody = (
  args: OpenAICompatBuildBodyArgs,
): OpenAICompatChatRequest => {
  const {
    modelId,
    messages,
    options,
    tools,
    toolChoice,
    streaming,
    responseFormat,
  } = args;
  const body: OpenAICompatChatRequest = {
    model: modelId,
    messages,
    ...(streaming ? { stream: true as const } : {}),
    ...(streaming ? { stream_options: { include_usage: true } } : {}),
  };
  // Registry-driven strip: models that reject sampling params (Sonnet 5 /
  // Opus 4.7+ / Fable 5 families — e.g. Claude served through litellm)
  // must not receive temperature/top_p. Applied in buildBody so the 400
  // one-shot retries, which reuse the built body, inherit the strip.
  const samplingParams = resolveSamplingParams(
    "openai-compatible",
    modelId,
    {
      ...(options.temperature !== undefined && options.temperature !== null
        ? { temperature: options.temperature }
        : {}),
      ...(options.topP !== undefined && options.topP !== null
        ? { topP: options.topP }
        : {}),
    },
    "openaiCompatible.buildBody",
  );
  Object.assign(
    body,
    toWireParams("openai-chat", {
      maxTokens: options.maxTokens ?? undefined,
      temperature: samplingParams.temperature,
      topP: samplingParams.topP,
      presencePenalty: options.presencePenalty ?? undefined,
      frequencyPenalty: options.frequencyPenalty ?? undefined,
      seed: options.seed ?? undefined,
      stopSequences: options.stopSequences,
    }),
  );
  if (tools) {
    body.tools = tools;
  }
  // tool_choice is only meaningful alongside a non-empty tools array, and
  // strict OpenAI-compatible backends (probed live on Cerebras 2026-08-27)
  // reject it outright with 400 wrong_api_format when tools are absent:
  // "'tool_choice' is only allowed when 'tools' are specified". Omitting it
  // is behavior-identical on lenient backends.
  if (toolChoice !== undefined && tools && tools.length > 0) {
    body.tool_choice = toolChoice;
  }
  if (responseFormat) {
    body.response_format = responseFormat;
  }
  // Provider-specific extras attached via options.extraBody (the explicit
  // channel from adjustBuildBodyOptions) land verbatim on the wire body.
  // Spread last — a provider that puts a core field here is intentionally
  // overriding it.
  if (options.extraBody) {
    Object.assign(body, options.extraBody);
  }
  return body;
};

export const parseSSEStream = async (
  body: ReadableStream<Uint8Array>,
  onTextDelta: (delta: string) => void,
  onReasoningDelta?: (delta: string) => void,
  // Told the usage a reply reported before it failed: those tokens were
  // spent, and a reply that fails returns no result to read them from.
  onFailedUsage?: (usage: NonNullable<OpenAICompatSSEResult["usage"]>) => void,
): Promise<OpenAICompatSSEResult> => {
  const failed = <E>(error: E): E => {
    if (result.usage) {
      onFailedUsage?.(result.usage);
    }
    return error;
  };
  const result: OpenAICompatSSEResult = {
    text: "",
    reasoning: "",
    toolCalls: new Map(),
    finishReason: null,
    usage: undefined,
  };
  const decoder = new TextDecoder();
  let parseErr: Error | undefined;
  // An upstream error frame or `finish_reason: "error"`.
  let streamErr: NeuroLinkError | undefined;
  // True once the upstream said it was done: `[DONE]` or any finish_reason.
  let sawTerminal = false;
  // Key of the tool call the previous delta wrote to (for unindexed deltas).
  let lastToolCallKey: number | undefined;
  let nextToolCallKey = 0;
  const toolCallKeysById = new Map<string, number>();

  const handleEvent = (msg: EventSourceMessage) => {
    if (streamErr) {
      return;
    }
    const data = msg.data;
    if (data === "[DONE]") {
      sawTerminal = true;
      return;
    }
    if (!data) {
      return;
    }
    let chunk: OpenAICompatChatStreamChunk;
    try {
      chunk = JSON.parse(data) as OpenAICompatChatStreamChunk;
    } catch (err) {
      parseErr = err instanceof Error ? err : new Error(String(err));
      return;
    }
    if (chunk.error) {
      streamErr ??= upstreamFailure(
        "Upstream sent an error frame mid-stream: ",
        chunk.error,
        result.text.length,
      );
      return;
    }
    if (chunk.usage) {
      result.usage = chunk.usage;
    }
    if (chunk.id && !result.id) {
      result.id = chunk.id;
    }
    if (chunk.model && !result.model) {
      result.model = chunk.model;
    }
    const choice = chunk.choices?.[0];
    if (!choice) {
      return;
    }
    const delta = choice.delta;
    if (delta?.content) {
      result.text += delta.content;
      onTextDelta(delta.content);
    }
    // Reasoner-model deltas: DeepSeek/NIM emit `reasoning_content`, some
    // gateways emit `reasoning`. The AI SDK's openai-compatible wrapper
    // surfaced these automatically; the native client must do the same.
    // `||` (not `??`) so an empty-string reasoning_content falls through to
    // a non-empty `reasoning` field instead of shadowing it.
    const reasoningDelta = delta?.reasoning_content || delta?.reasoning;
    if (reasoningDelta) {
      result.reasoning += reasoningDelta;
      onReasoningDelta?.(reasoningDelta);
    }
    if (delta?.tool_calls) {
      for (const tc of delta.tool_calls) {
        if (
          tc.index !== undefined &&
          (!Number.isSafeInteger(tc.index) ||
            tc.index < 0 ||
            tc.index >= Number.MAX_SAFE_INTEGER)
        ) {
          parseErr = new Error("Streamed tool call has an invalid index");
          return;
        }
        const id =
          typeof tc.id === "string" && tc.id.length > 0 ? tc.id : undefined;
        const knownKey =
          id === undefined ? undefined : toolCallKeysById.get(id);
        // Gemini's OpenAI-compatible endpoint omits `index`: an unindexed
        // repeated id continues its own call. A new identity/name starts a
        // call; anonymous fragments continue the last call. Allocation stays
        // constant-time instead of rescanning every earlier stream entry.
        const index =
          tc.index ??
          knownKey ??
          (id || tc.function?.name || lastToolCallKey === undefined
            ? nextToolCallKey
            : lastToolCallKey);
        if (
          !Number.isSafeInteger(index) ||
          index >= Number.MAX_SAFE_INTEGER ||
          (knownKey !== undefined && knownKey !== index)
        ) {
          parseErr = new Error("Streamed tool call has a conflicting identity");
          return;
        }
        nextToolCallKey = Math.max(nextToolCallKey, index + 1);
        lastToolCallKey = index;
        let state = result.toolCalls.get(index);
        if (
          state &&
          id !== undefined &&
          state.id !== id &&
          toolCallKeysById.has(state.id)
        ) {
          parseErr = new Error("Streamed tool call has a conflicting identity");
          return;
        }
        if (!state) {
          state = {
            id: id ?? `call_${index}_${Date.now()}`,
            name: tc.function?.name ?? "",
            argsBuffered: "",
          };
          result.toolCalls.set(index, state);
        } else if (id !== undefined) {
          state.id = id;
        }
        if (id !== undefined) {
          toolCallKeysById.set(id, index);
        }
        if (tc.function?.name) {
          state.name = tc.function.name;
        }
        if (tc.function?.arguments) {
          state.argsBuffered += tc.function.arguments;
        }
      }
    }
    if (choice.finish_reason === "error") {
      streamErr ??= streamFailure(
        "OPENAI_COMPAT_STREAM_FINISH_ERROR",
        'Upstream ended the stream with finish_reason "error".',
        { partialTextLength: result.text.length },
      );
      return;
    }
    if (choice.finish_reason) {
      sawTerminal = true;
      result.finishReason = choice.finish_reason;
    }
  };

  const parser = createParser({ onEvent: handleEvent });
  const reader = body.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      parser.feed(decoder.decode(value, { stream: true }));
      if (streamErr) {
        try {
          await reader.cancel();
        } catch {
          // Keep the original upstream error when reader cleanup fails.
        }
        break;
      }
    }
    parser.feed(decoder.decode());
  } catch (readError) {
    throw failed(readError);
  } finally {
    reader.releaseLock();
  }
  if (parseErr) {
    throw failed(parseErr);
  }

  if (streamErr) {
    throw failed(streamErr);
  }
  // The body closed without `[DONE]` or a finish_reason: truncated stream.
  // Not retriable (same as ANTHROPIC_STREAM_TRUNCATED).
  if (!sawTerminal) {
    throw failed(
      streamFailure(
        "OPENAI_COMPAT_STREAM_TRUNCATED",
        "Stream ended before [DONE] or a finish_reason; the response is incomplete.",
        { partialTextLength: result.text.length },
      ),
    );
  }

  return result;
};

/**
 * The failure for an error body an upstream sent. It quotes the upstream with
 * the credentials in its URLs removed, cleaned before it is cut so that no cut
 * can leave half a password. The error rules still read it as it arrived.
 */
export function upstreamFailure(
  prefix: string,
  upstream: { message?: unknown },
  partialTextLength: number,
): NeuroLinkError {
  const said = String(upstream.message ?? JSON.stringify(upstream));
  const failure = streamFailure(
    "OPENAI_COMPAT_STREAM_ERROR_FRAME",
    `${prefix}${redactUrlSecrets(said).slice(0, 500)}`,
    {
      upstreamError: ownedPrefix(
        redactUrlSecrets(JSON.stringify(upstream)),
        500,
      ),
      partialTextLength,
    },
  );
  rememberReceivedMessage(failure, `${prefix}${said.slice(0, 500)}`);
  return failure;
}

export function streamFailure(
  code: string,
  message: string,
  context: Record<string, unknown>,
): NeuroLinkError {
  return new NeuroLinkError({
    code,
    message,
    category: ErrorCategory.NETWORK,
    severity: ErrorSeverity.HIGH,
    retriable: false,
    context,
  });
}

function extractOpenAICompatErrorMessage(
  parsed: OpenAICompatErrorBody | undefined,
): string | undefined {
  const message = parsed?.error?.message;
  if (typeof message === "string" && message.trim().length > 0) {
    return message;
  }
  if (Array.isArray(message)) {
    const pydanticMessages = message
      .map((item) => item.msg?.trim())
      .filter((item): item is string => item !== undefined && item.length > 0);
    if (pydanticMessages.length > 0) {
      return pydanticMessages.join("; ");
    }
  }
  return typeof parsed?.detail === "string" && parsed.detail.trim().length > 0
    ? parsed.detail
    : undefined;
}

export const buildAPIError = async (
  url: string,
  body: OpenAICompatChatRequest,
  res: Response,
): Promise<Error> => {
  let bodyText: string | undefined;
  let parsed: OpenAICompatErrorBody | undefined;
  try {
    bodyText = await res.text();
    parsed = bodyText
      ? (JSON.parse(bodyText) as OpenAICompatErrorBody)
      : undefined;
  } catch {
    parsed = undefined;
  }
  const msg =
    extractOpenAICompatErrorMessage(parsed) ??
    `OpenAI-compatible request failed with status ${res.status}`;
  const err = new Error(msg) as Error & {
    statusCode?: number;
    requestBody?: unknown;
    responseBody?: string;
    responseHeaders?: Record<string, string>;
    url?: string;
  };
  err.statusCode = res.status;
  // Response headers carry rate-limit hints (Retry-After, X-RateLimit-*)
  // that withProviderRetry needs to honor short waits and surface long ones.
  // Allowlisted to just those — attaching every header would let unrelated
  // (potentially sensitive) values like set-cookie or internal routing
  // headers ride along when the error is logged.
  err.responseHeaders = Object.fromEntries(
    [...res.headers.entries()].filter(([key]) => {
      const lower = key.toLowerCase();
      return lower === "retry-after" || lower.startsWith("x-ratelimit-");
    }),
  );
  err.url = url;
  // Redacted summary only — never attach raw prompts, tool definitions, or
  // tool arguments to the thrown error. Anything serialized by upstream
  // logging would leak them otherwise.
  err.requestBody = {
    model: body.model,
    stream: body.stream === true,
    tool_count: body.tools?.length ?? 0,
  };
  if (bodyText !== undefined) {
    err.responseBody = bodyText;
  }
  return err;
};

// Deferred-promise pair for `usage` and `finishReason` so the analytics
// collector resolves with the actual aggregated values after the multi-step
// loop ends, not the zeros they had at result-construction time.
export const createDeferredAnalytics = () => {
  let resolveUsage: (u: DeferredUsage) => void = () => {};
  const usagePromise = new Promise<DeferredUsage>((r) => {
    resolveUsage = r;
  });
  let resolveFinish: (reason: string) => void = () => {};
  const finishPromise = new Promise<string>((r) => {
    resolveFinish = r;
  });
  return { usagePromise, finishPromise, resolveUsage, resolveFinish };
};

/** A response's reasoning tokens, capped at its completion_tokens (never negative). */
const includedReasoningTokens = (u: OpenAICompatUsage): number => {
  const reasoning = Math.max(
    0,
    u.completion_tokens_details?.reasoning_tokens ?? 0,
  );
  return typeof u.completion_tokens === "number"
    ? Math.min(reasoning, Math.max(0, u.completion_tokens))
    : reasoning;
};

export const mergeUsage = (
  a: OpenAICompatUsage | undefined,
  b: OpenAICompatUsage | undefined,
): OpenAICompatUsage | undefined => {
  if (!a) {
    return b;
  }
  if (!b) {
    return a;
  }
  // Sum the nested details too — narrowing to the three flat scalars here
  // silently dropped cached_tokens / reasoning_tokens the first time two
  // steps were merged (single-step streams passed the object through
  // untouched, so the loss only showed up in multi-step tool loops).
  const cachedTokens =
    (a.prompt_tokens_details?.cached_tokens ?? 0) +
    (b.prompt_tokens_details?.cached_tokens ?? 0);
  // Reasoning is a subset of each response's completion_tokens, so each
  // side is capped at its own completion count before the sum, the same
  // per-response rule the generate path applies (doGenerate caps every
  // response, the loop adds them). Capping only the merged total let one
  // response's excess reasoning spill into another's output allowance.
  const reasoningTokens =
    includedReasoningTokens(a) + includedReasoningTokens(b);
  // A step that omits total_tokens contributes its prompt+completion sum
  // instead of 0 — otherwise one totals-reporting step next to one that
  // omits it yields a nonzero-but-partial aggregate that downstream
  // consumers trust over their own prompt+completion fallback.
  const stepTotal = (u: OpenAICompatUsage): number =>
    u.total_tokens || (u.prompt_tokens ?? 0) + (u.completion_tokens ?? 0);
  return {
    prompt_tokens: (a.prompt_tokens ?? 0) + (b.prompt_tokens ?? 0),
    completion_tokens: (a.completion_tokens ?? 0) + (b.completion_tokens ?? 0),
    total_tokens: stepTotal(a) + stepTotal(b),
    ...(cachedTokens > 0
      ? { prompt_tokens_details: { cached_tokens: cachedTokens } }
      : {}),
    ...(reasoningTokens > 0
      ? { completion_tokens_details: { reasoning_tokens: reasoningTokens } }
      : {}),
  };
};
