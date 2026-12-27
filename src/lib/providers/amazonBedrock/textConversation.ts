import type {
  BedrockMessage,
  ModelMessage,
  StreamOptions,
  TextGenerationOptions,
} from "../../types/index.js";
import { isTextContent } from "../../types/index.js";
import {
  appendTextContentToText,
  buildMessagesArray,
} from "../../utils/messageBuilder.js";

/** One history message as text; a replayed tool step is labelled with its call. */
function textOf(message: ModelMessage): string {
  if (typeof message.content === "string") {
    return message.content;
  }
  return message.content
    .map((part) => {
      switch (part.type) {
        case "text":
          return part.text;
        case "tool-call":
          return `[tool_use:${part.toolCallId}:${part.toolName}] ${JSON.stringify(part.input ?? {})}`;
        case "tool-result": {
          const { output } = part;
          const value =
            typeof output === "object" && output && "value" in output
              ? output.value
              : output;
          return [
            `[tool_result:${part.toolCallId}] Recorded output of the tool:`,
            typeof value === "string" ? value : JSON.stringify(value),
            `[end of tool_result:${part.toolCallId}]`,
          ].join("\n");
        }
        default:
          return "";
      }
    })
    .filter(Boolean)
    .join("\n");
}

/**
 * Whether the request goes as text, also when given as content parts. Audio and
 * video are sent beside content parts only, not beside `input.text` alone.
 */
export function isTextInput(
  input: StreamOptions["input"] | undefined,
): boolean {
  return !(
    input?.images?.length ||
    input?.files?.length ||
    input?.csvFiles?.length ||
    input?.pdfFiles?.length ||
    (input?.content?.length &&
      (input.audioFiles?.length || input.videoFiles?.length)) ||
    input?.content?.some((part) => !isTextContent(part))
  );
}

/**
 * Messages in the order Converse wants: the user's first, then alternating
 * roles. Neighbours of one role share a message, with a blank line between
 * their texts, and turns of the assistant before the first user turn are left
 * out.
 */
export function alternateRoles(messages: BedrockMessage[]): BedrockMessage[] {
  const turns: BedrockMessage[] = [];
  for (const { role, content } of messages) {
    const last = turns.at(-1);
    if (last?.role !== role) {
      if (content.length > 0 && (last || role === "user")) {
        turns.push({ role, content: [...content] });
      }
      continue;
    }
    const [first, ...rest] = content;
    const end = last.content.at(-1);
    if (first?.text !== undefined && end?.text !== undefined) {
      last.content[last.content.length - 1] = {
        text: `${end.text}\n\n${first.text}`,
      };
      last.content.push(...rest);
    } else {
      last.content.push(...content);
    }
  }
  return turns;
}

/**
 * A text request as Converse messages: the earlier turns, then the question.
 *
 * Everything that is not the assistant's goes to the user, and blank texts are
 * left out. Shared turns are one text block: the model bridge joins the blocks
 * of a message with nothing between them.
 */
export async function buildTextConversation(
  options: TextGenerationOptions | StreamOptions,
  text: string,
): Promise<BedrockMessage[]> {
  const question = appendTextContentToText(
    (options.input as StreamOptions["input"])?.content?.filter(isTextContent) ??
      [],
    text,
  );
  if (!options.conversationMessages?.length) {
    return [{ role: "user", content: [{ text: question }] }];
  }
  const messages = await buildMessagesArray({
    conversationMessages: options.conversationMessages,
    replayToolSteps: options.replayToolSteps,
  });
  // With a history, the first message is the builder's own system prompt;
  // Bedrock sends its system prompt separately.
  const history = messages.slice(messages[0]?.role === "system" ? 1 : 0);
  // A tool step before the first user turn would lose its call, which is an
  // assistant turn, and keep its result.
  const start = history.findIndex(
    ({ role }) => role !== "assistant" && role !== "tool",
  );
  const turns = (start < 0 ? [] : history.slice(start))
    .map(
      (message): BedrockMessage => ({
        role: message.role === "assistant" ? "assistant" : "user",
        content: [{ text: textOf(message) }],
      }),
    )
    .filter(({ content }) => content[0].text?.trim());
  return alternateRoles([
    ...turns,
    { role: "user", content: [{ text: question }] },
  ]);
}
