import type Anthropic from "@anthropic-ai/sdk";
import type { AnthropicPendingToolUse } from "../../types/index.js";
import { stringifyFinalResultInput } from "./structuredOutput.js";
import { stringifyToolInput } from "../openaiChatCompletionsClient.js";
import { FINAL_RESULT_TOOL_NAME } from "../rules/finalResultTool.js";
import { logger } from "../../utils/logger.js";
import {
  getFinishReasonMap,
  translateFinishReason,
} from "../rules/finishReasons.js";

const reasons = getFinishReasonMap("anthropic", "messages");

export function mapAnthropicFinishReason(
  raw: string | null | undefined,
  atToolCap = false,
) {
  return (translateFinishReason(reasons, raw, atToolCap) ?? "stop") as
    | "stop"
    | "length"
    | "tool-calls"
    | "content-filter";
}

// JSON responses and message_start carry the same disjoint token counts.
// Only SSE has subsequent cumulative deltas and a per-TTL breakdown to track.
export function readAnthropicUsage(
  usage: Anthropic.Messages.Usage | undefined,
) {
  const input = usage?.input_tokens ?? 0;
  const cacheRead = usage?.cache_read_input_tokens ?? 0;
  const cacheWrite = usage?.cache_creation_input_tokens ?? 0;
  return {
    input,
    cacheRead,
    cacheWrite,
    totalInput: input + cacheRead + cacheWrite,
    output: usage?.output_tokens ?? 0,
  };
}

// Streaming keeps the first terminal call in arrival order. JSON visits
// every block, so the last such call supplies the answer. Preserve raw SSE
// input here because a truncated payload cannot round-trip through parseArgs.
export function readTerminalAnswer(
  call: Anthropic.Messages.ToolUseBlock | AnthropicPendingToolUse,
  terminalName: string | undefined,
): string | undefined {
  if (!terminalName || call.name !== terminalName) {
    return undefined;
  }
  return "inputJson" in call
    ? stringifyFinalResultInput(call.inputJson)
    : stringifyToolInput(call.input);
}

export function readAnthropicMessage(
  response: Anthropic.Messages.Message,
  jsonTool: string | undefined,
  finalResultActive: boolean,
) {
  const content: Array<{ type: string } & Record<string, unknown>> = [];
  let finalResultText: string | undefined;
  // Text emitted in forced-json mode, kept only as a fallback (see below).
  const jsonModeText: string[] = [];
  let jsonToolAnswered = false;
  for (const block of response.content) {
    if (block.type === "thinking") {
      // The signature rides along in providerOptions because Anthropic
      // rejects a replayed thinking block without it, and the tool loop
      // pushes this part straight back into the conversation.
      content.push({
        type: "reasoning",
        text: block.thinking,
        providerOptions: {
          anthropic: { signature: block.signature },
        },
      });
    } else if (block.type === "redacted_thinking") {
      // Encrypted reasoning: no readable text, but it must still be
      // replayed verbatim or the turn is rejected.
      content.push({
        type: "reasoning",
        text: "",
        providerOptions: {
          anthropic: {
            redactedData: (block as { data?: string }).data,
          },
        },
      });
    } else if (block.type === "text") {
      // In forced-json mode the payload arrives via the tool input, not
      // text — pass text through only in normal mode.
      if (jsonTool) {
        jsonModeText.push(block.text);
      } else {
        content.push({ type: "text", text: block.text });
      }
    } else if (block.type === "tool_use") {
      if (jsonTool && block.name === jsonTool) {
        // Unwrap the synthetic tool call back into text JSON.
        jsonToolAnswered = true;
        content.push({
          type: "text",
          text: stringifyToolInput(block.input),
        });
      } else {
        const answer = readTerminalAnswer(
          block,
          finalResultActive ? FINAL_RESULT_TOOL_NAME : undefined,
        );
        if (answer !== undefined) {
          finalResultText = answer;
          continue;
        }
        content.push({
          type: "tool-call",
          toolCallId: block.id,
          toolName: block.name,
          input: stringifyToolInput(block.input),
        });
      }
    }
  }
  // Forced-json mode normally drops text blocks because the payload rides
  // in the synthetic tool's input. But when the response is cut short
  // (stop_reason "max_tokens") the tool call can be missing entirely, and
  // dropping the text would leave an EMPTY completion with nothing for
  // coerceJsonToSchema to recover. Fall back to the text so a partial
  // object can still be salvaged and flagged truncated.
  if (jsonTool && !jsonToolAnswered && jsonModeText.length > 0) {
    content.push({ type: "text", text: jsonModeText.join("") });
  }

  // final_result is terminal — parity with the native Claude-on-Vertex
  // and Gemini loops, which break out of the tool loop the moment it
  // arrives. Reasoning blocks are kept; any prose preamble and any tool
  // calls issued alongside it are dropped so `text` is exactly the
  // structured payload and the AI-SDK loop stops here.
  if (finalResultText !== undefined) {
    const reasoning = content.filter((part) => part.type === "reasoning");
    content.length = 0;
    content.push(...reasoning, { type: "text", text: finalResultText });
    logger.debug(
      "[Anthropic] Extracted structured output from final_result tool (generate)",
      { chars: finalResultText.length },
    );
  }

  // A JSON Messages reply always carries usage. Without it, fail as before
  // rather than report zero tokens a caller cannot tell from real usage.
  // The streaming fold is different: a stream can begin without usage.
  if (!response.usage) {
    throw new TypeError("Anthropic message response has no usage");
  }
  const usage = readAnthropicUsage(response.usage);
  const reason = mapAnthropicFinishReason(response.stop_reason);
  return {
    content,
    finishReason: {
      // A final_result call ends the turn: the provider reports
      // stop_reason "tool_use", but no tool call is surfaced, so
      // reporting "tool-calls" would misread as a step-capped turn.
      // `raw` still carries the provider's verbatim stop_reason.
      //
      // Only "tool-calls" is substituted, never every reason. The turn
      // can also end at stop_reason "max_tokens" — the model was still
      // writing the final_result arguments when the output ceiling hit,
      // so the structured payload is cut mid-JSON. Reporting that as
      // "stop" told the caller the response was complete: neurolink.ts's
      // `finishReason === "length"` check never fired, so `jsonTruncated`
      // stayed unset and no truncation warning was logged, leaving a
      // partial object indistinguishable from a whole one. This mirrors
      // the streaming path, which already narrows the same substitution
      // to a "tool-calls" reason.
      unified:
        finalResultText !== undefined && reason === "tool-calls"
          ? ("stop" as const)
          : reason,
      raw: response.stop_reason ?? "stop",
    },
    usage: {
      inputTokens: {
        total: usage.totalInput,
        noCache: usage.input,
        cacheRead: usage.cacheRead,
        cacheWrite: usage.cacheWrite,
      },
      outputTokens: {
        total: usage.output,
        text: usage.output,
        reasoning: undefined,
      },
    },
  };
}
