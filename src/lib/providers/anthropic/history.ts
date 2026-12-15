import type Anthropic from "@anthropic-ai/sdk";
import { cacheControlOf } from "./cacheControl.js";
import {
  toAnthropicImageBlock,
  fileToAnthropicBlock,
} from "../anthropicImageBlocks.js";
import { stringifyAnthropicToolOutput } from "./toolOutput.js";
/**
 * Convert NeuroLink/V3-shaped messages (the shape produced by
 * buildMessagesForStream and by the AI-SDK prompt on the V3 doGenerate path)
 * into the Anthropic Messages payload: a top-level `system` string plus
 * alternating user/assistant messages with typed content blocks.
 */
export const messagesToAnthropic = (
  msgs: ReadonlyArray<{
    role: string;
    content: unknown;
    toolCallId?: string;
  }>,
): {
  system?: string | Anthropic.Messages.TextBlockParam[];
  messages: Anthropic.Messages.MessageParam[];
} => {
  const systemBlocks: Anthropic.Messages.TextBlockParam[] = [];
  const messages: Anthropic.Messages.MessageParam[] = [];

  const partsOf = (content: unknown): unknown[] =>
    Array.isArray(content) ? content : [content];

  // Message-level cache breakpoints apply to the message's LAST content
  // block (the AI-SDK convention MessageBuilder relies on).
  const applyMessageCacheControl = (
    blocks: Anthropic.Messages.ContentBlockParam[],
    msg: unknown,
  ): void => {
    const cc = cacheControlOf(msg);
    if (cc && blocks.length > 0) {
      const last = blocks[blocks.length - 1] as { cache_control?: unknown };
      last.cache_control = cc;
    }
  };

  for (const msg of msgs) {
    switch (msg.role) {
      case "system": {
        const text =
          typeof msg.content === "string"
            ? msg.content
            : partsOf(msg.content)
                .map((p) =>
                  typeof p === "string"
                    ? p
                    : String((p as { text?: string })?.text ?? ""),
                )
                .join("\n");
        const cc = cacheControlOf(msg);
        systemBlocks.push({
          type: "text",
          text,
          ...(cc ? { cache_control: cc } : {}),
        });
        break;
      }
      case "user": {
        const blocks: Anthropic.Messages.ContentBlockParam[] = [];
        for (const part of partsOf(msg.content)) {
          if (typeof part === "string") {
            if (part.length > 0) {
              blocks.push({ type: "text", text: part });
            }
            continue;
          }
          const p = part as {
            type?: string;
            text?: string;
            image?: unknown;
            data?: unknown;
            url?: unknown;
          };
          if (p?.type === "text" && typeof p.text === "string") {
            const cc = cacheControlOf(p);
            blocks.push({
              type: "text",
              text: p.text,
              ...(cc ? { cache_control: cc } : {}),
            });
          } else if (p?.type === "image" || p?.type === "image_url") {
            const img = toAnthropicImageBlock(p.image ?? p.data ?? p.url);
            if (img) {
              const cc = cacheControlOf(p);
              blocks.push(cc ? { ...img, cache_control: cc } : img);
            }
          } else if (p?.type === "file") {
            // AI-SDK v6 encodes images AND PDFs as `type:"file"` parts in the
            // LanguageModel prompt that `doGenerate` receives. Without this
            // branch the image is dropped on the tool-using generate path and
            // the model never sees it ("no image detected").
            //
            // Runtime guard: p comes from message parsing and may not match the
            // expected shape. Verify p is an object and that mediaType, if
            // present, is a string (not an object/array from a malformed part).
            // Skip gracefully rather than passing a bad shape to fileToAnthropicBlock.
            const isValidFilePart =
              typeof p === "object" &&
              p !== null &&
              ("mediaType" in p
                ? typeof (p as Record<string, unknown>).mediaType === "string"
                : true);
            const block = isValidFilePart
              ? fileToAnthropicBlock(
                  p as { mediaType?: string; data?: unknown },
                )
              : undefined;
            if (block) {
              const cc = cacheControlOf(p);
              if (cc) {
                // block is a fresh object from fileToAnthropicBlock; mutate in
                // place to keep the discriminated-union type (a spread widens it
                // past ContentBlockParam).
                (
                  block as {
                    cache_control?: Anthropic.Messages.CacheControlEphemeral;
                  }
                ).cache_control = cc;
              }
              blocks.push(block);
            }
          }
        }
        if (blocks.length > 0) {
          applyMessageCacheControl(blocks, msg);
          messages.push({ role: "user", content: blocks });
        }
        break;
      }
      case "assistant": {
        const blocks: Anthropic.Messages.ContentBlockParam[] = [];
        // Extended thinking must come back byte-identical — signature
        // included — or Anthropic rejects the turn, and the loop replays this
        // message on every tool step. Blocks are emitted in content order
        // rather than hoisted: `interleaved-thinking-2025-05-14` (requested in
        // the beta header) lets thinking appear between tool calls, so
        // reordering would corrupt the chain it validates.
        for (const part of partsOf(msg.content)) {
          if (typeof part === "string") {
            if (part.length > 0) {
              blocks.push({ type: "text", text: part });
            }
            continue;
          }
          const p = part as {
            type?: string;
            text?: string;
            toolCallId?: string;
            toolName?: string;
            input?: unknown;
            providerOptions?: Record<string, Record<string, unknown>>;
          };
          if (p?.type === "reasoning") {
            const meta = p.providerOptions?.anthropic;
            const redacted = meta?.redactedData;
            if (typeof redacted === "string" && redacted.length > 0) {
              blocks.push({ type: "redacted_thinking", data: redacted });
              continue;
            }
            const signature = meta?.signature;
            // Both halves required, matching loopAdapter's check on the
            // streaming path: Anthropic rejects a thinking block that is
            // unsigned, and equally one whose text is empty. Reasoning from a
            // provider that never produced a signature (a reasoner model's
            // plain text) is not an Anthropic thinking block at all, and an
            // empty one carries nothing worth replaying — either way, dropping
            // it beats sending a block that will be refused.
            if (
              typeof signature === "string" &&
              signature.length > 0 &&
              typeof p.text === "string" &&
              p.text.length > 0
            ) {
              blocks.push({ type: "thinking", thinking: p.text, signature });
            }
            continue;
          }
          if (p?.type === "text" && typeof p.text === "string") {
            if (p.text.length > 0) {
              const cc = cacheControlOf(p);
              blocks.push({
                type: "text",
                text: p.text,
                ...(cc ? { cache_control: cc } : {}),
              });
            }
          } else if (p?.type === "tool-call") {
            let input: unknown = p.input;
            if (typeof input === "string") {
              try {
                input = JSON.parse(input);
              } catch {
                input = {};
              }
            }
            blocks.push({
              type: "tool_use",
              id: p.toolCallId ?? "",
              name: p.toolName ?? "",
              input: input ?? {},
            });
          }
        }
        if (blocks.length > 0) {
          applyMessageCacheControl(blocks, msg);
          messages.push({ role: "assistant", content: blocks });
        }
        break;
      }
      case "tool": {
        // Tool results are user-role messages with tool_result blocks.
        const blocks: Anthropic.Messages.ContentBlockParam[] = [];
        if (Array.isArray(msg.content)) {
          for (const part of msg.content) {
            const p = part as {
              type?: string;
              toolCallId?: string;
              output?: unknown;
            };
            if (p?.type === "tool-result") {
              blocks.push({
                type: "tool_result",
                tool_use_id: p.toolCallId ?? "",
                content: stringifyAnthropicToolOutput(p.output),
              });
            }
          }
        } else if (typeof msg.content === "string") {
          blocks.push({
            type: "tool_result",
            tool_use_id: msg.toolCallId ?? "",
            content: msg.content,
          });
        }
        if (blocks.length > 0) {
          messages.push({ role: "user", content: blocks });
        }
        break;
      }
    }
  }

  // Plain-string system when no cache breakpoints are present (matches the
  // previous wire shape); block form only when cache_control must ride along.
  const system =
    systemBlocks.length === 0
      ? undefined
      : systemBlocks.some((b) => b.cache_control)
        ? systemBlocks
        : systemBlocks.map((b) => b.text).join("\n\n");

  return {
    ...(system !== undefined ? { system } : {}),
    messages,
  };
};
