import { matchesProviderTrait } from "../factories/providerDescriptors.js";
import type {
  ChatMessage,
  StreamOptions,
  TextGenerationOptions,
} from "../types/index.js";
import { resolveNativeDialect } from "../providers/rules/nativeDialect.js";
import { isGemini3Model } from "./modelDetection.js";

const isWireToolRow = (row: ChatMessage): boolean =>
  row.metadata?.fromWire === true &&
  (row.role === "tool_call" || row.role === "tool_result");

const declaresNoTools = (options: TextGenerationOptions | StreamOptions) =>
  options.disableTools === true ||
  (!!options.tools && Object.keys(options.tools).length === 0);

/** A tool result as text, between a label with its call's id and an end line. */
export function toolResultText(id: string | undefined, text: string): string {
  return [
    `[tool_result:${id}] Recorded output of the tool:`,
    text,
    `[end of tool_result:${id}]`,
  ].join("\n");
}

/** One row as text: a tool turn is labelled with its call's id. */
function rowText(row: ChatMessage): string {
  if (row.role === "tool_call") {
    return `[tool_use:${row.toolCallId}:${row.tool}] ${row.metadata?.rawArguments ?? JSON.stringify(row.args ?? {})}`;
  }
  return row.role === "tool_result"
    ? toolResultText(row.toolCallId, row.content)
    : row.content;
}

/** A caller's tool turns, written into the user and assistant text. */
function toolRowsAsText(rows: ChatMessage[]): ChatMessage[] {
  const out: ChatMessage[] = [];
  for (const row of rows) {
    const content = rowText(row);
    if (!isWireToolRow(row)) {
      out.push(row);
    } else if (row.role === "tool_result") {
      out.push({ id: row.id, role: "user", content });
    } else {
      const last = out.at(-1);
      if (last?.role === "assistant") {
        out[out.length - 1] = {
          ...last,
          content: `${last.content}\n${content}`,
        };
      } else {
        out.push({ id: row.id, role: "assistant", content });
      }
    }
  }
  return out;
}

/**
 * The form of a request for a provider that cannot take a caller's tool turns
 * (or, with `always`, the plain form of a request that was refused):
 * the turns become text. A request that ends in a tool result has no new text,
 * so everything from the last question on (the question, the calls made for it
 * and every result) is sent as the newest user turn. Each provider applies this
 * to the call it is about to serve, so it holds however the provider was
 * chosen. The caller's options are left as they are, for any later attempt on
 * another provider.
 */
export function toolTurnsAsText<
  T extends TextGenerationOptions | StreamOptions,
>(
  providerName: string,
  options: T,
  { model, always }: { model?: string; always?: boolean } = {},
): T {
  const rows = options.conversationMessages;
  const isA = (trait: "noToolHistory" | "replaysThoughtSignature") =>
    matchesProviderTrait(providerName, trait, {
      aliases: true,
      caseSensitive: false,
    });
  if (
    !rows?.some(isWireToolRow) ||
    !(
      always ||
      // The other modes leave the calls and results out, or name them only.
      (options.replayToolSteps === "full" &&
        (isA("noToolHistory") ||
          // Gemini 3 refuses a replayed call without the signature it issued,
          // which an OpenAI caller cannot send back.
          (isA("replaysThoughtSignature") && isGemini3Model(model ?? "")) ||
          // Anthropic refuses tool turns in a request that declares no tools.
          (declaresNoTools(options) &&
            resolveNativeDialect(providerName, model ?? "")?.wire ===
              "anthropic-messages")))
    )
  ) {
    return options;
  }
  let text =
    ("prompt" in options ? options.prompt : undefined) || options.input?.text;
  let history = rows;
  if (!text && rows.at(-1)?.role === "tool_result") {
    const asked = Math.max(
      rows.findLastIndex((row) => row.role === "user"),
      0,
    );
    // Each turn here that is not the user's own starts by saying whose it is.
    text = rows
      .slice(asked)
      .map((row) => {
        const line = rowText(row);
        return !line || row.role === "user" || row.role.startsWith("tool_")
          ? line
          : `[${row.role}] ${line}`;
      })
      .filter(Boolean)
      .join("\n");
    history = rows.slice(0, asked);
  }
  return {
    ...options,
    input: { ...options.input, text },
    ...("prompt" in options && { prompt: text }),
    conversationMessages: toolRowsAsText(history),
    // Otherwise the mode stays, for the tool steps the SDK itself recorded.
    ...(always && { replayToolSteps: undefined }),
  };
}
