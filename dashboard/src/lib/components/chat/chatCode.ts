import {
  STREAM_ROUTE_ACCEPTS,
  parseSchema,
  supportsThinkingLevel,
  toolChoiceValue,
  type ChatSettings,
} from "$lib/api/chat";

/**
 * "Show as code" for a chat turn: the `neurolink.stream()` call and the CLI command that make the same request.
 * Options the dashboard's stream route does not forward yet are still valid SDK options, so they are written
 * under a comment that says so rather than dropped.
 */
export type ChatCodeInput = {
  settings: ChatSettings;
  text: string;
  sessionId: string;
  /** File names of the turn's attachments, split the way `input` takes them. */
  images: string[];
  files: string[];
};

type Line = { text: string; sent: boolean };

export function chatSdkCode({ settings, text, sessionId, images, files }: ChatCodeInput): string {
  const accepts = STREAM_ROUTE_ACCEPTS;
  const input = [`text: ${JSON.stringify(text)}`];
  if (images.length) input.push(`images: [${images.map(readFile).join(", ")}]`);
  if (files.length) input.push(`files: [${files.map((f) => JSON.stringify(`./${f}`)).join(", ")}]`);

  const lines: Line[] = [{ text: `input: { ${input.join(", ")} }`, sent: true }];
  const add = (text: string, sent: boolean): void => void lines.push({ text, sent });
  if (settings.provider) add(`provider: ${JSON.stringify(settings.provider)}`, true);
  if (settings.model) add(`model: ${JSON.stringify(settings.model)}`, true);
  if (settings.systemPrompt) add(`systemPrompt: ${JSON.stringify(settings.systemPrompt)}`, true);
  if (settings.temperature !== undefined) add(`temperature: ${settings.temperature}`, true);
  if (settings.maxTokens) add(`maxTokens: ${settings.maxTokens}`, true);

  if (settings.collections?.length)
    add(
      `rag: { files: ["./docs/…"] }, // the dashboard collection${settings.collections.length > 1 ? "s" : ""} ${settings.collections.join(", ")}`,
      accepts.collections,
    );
  if (settings.skills?.length)
    add(`skills: { preload: ${JSON.stringify(settings.skills)} }`, accepts.skills);
  if (settings.thinkingLevel && supportsThinkingLevel(settings.provider, settings.model))
    add(
      `thinkingConfig: { thinkingLevel: ${JSON.stringify(settings.thinkingLevel)} }`,
      accepts.thinkingLevel,
    );
  const schema = parseSchema(settings.schema);
  if (schema.ok && schema.value) add(`schema: ${JSON.stringify(schema.value)}`, accepts.schema);
  if (settings.maxSteps) add(`maxSteps: ${settings.maxSteps}`, accepts.maxSteps);
  const toolChoice = toolChoiceValue(settings.toolChoice);
  if (toolChoice) add(`toolChoice: ${JSON.stringify(toolChoice)}`, accepts.toolChoice);
  const chain = (settings.fallback ?? []).filter((s) => s.provider);
  if (chain.length)
    add(
      `providerFallback: ((chain) => async () => chain.shift() ?? null)(${JSON.stringify(chain)})`,
      accepts.fallback,
    );
  if (settings.timeoutSeconds) add(`timeout: ${settings.timeoutSeconds * 1000}`, accepts.timeout);
  add(`context: { sessionId: ${JSON.stringify(sessionId)} }`, true);

  const sent = lines.filter((l) => l.sent).map((l) => `  ${l.text},`);
  const pending = lines.filter((l) => !l.sent).map((l) => `  ${l.text},`);
  const body = pending.length
    ? [
        ...sent,
        `  // Not forwarded by the dashboard's stream route yet; the SDK takes them as written:`,
        ...pending,
      ]
    : sent;
  const header = images.length
    ? `import { readFileSync } from "node:fs";\nimport { NeuroLink } from "@juspay/neurolink";`
    : `import { NeuroLink } from "@juspay/neurolink";`;
  return `${header}\n\nconst neurolink = new NeuroLink();\nconst result = await neurolink.stream({\n${body.join("\n")}\n});\nfor await (const chunk of result.stream) {\n  process.stdout.write(chunk.content);\n}`;
}

export function chatCliCode({ settings, text, images, files }: ChatCodeInput): string {
  const flags: string[] = [];
  if (settings.provider) flags.push(`--provider ${settings.provider}`);
  if (settings.model) flags.push(`--model ${settings.model}`);
  if (settings.temperature !== undefined) flags.push(`--temperature ${settings.temperature}`);
  if (settings.maxTokens) flags.push(`--max-tokens ${settings.maxTokens}`);
  if (settings.systemPrompt) flags.push(`--system ${JSON.stringify(settings.systemPrompt)}`);
  for (const image of images) flags.push(`--image ${JSON.stringify(`./${image}`)}`);
  for (const file of files) flags.push(`--file ${JSON.stringify(`./${file}`)}`);
  if (settings.thinkingLevel && supportsThinkingLevel(settings.provider, settings.model))
    flags.push(`--thinking-level ${settings.thinkingLevel}`);
  if (settings.maxSteps) flags.push(`--max-steps ${settings.maxSteps}`);
  if (settings.timeoutSeconds) flags.push(`--timeout ${settings.timeoutSeconds}`);
  return `neurolink stream ${JSON.stringify(text)} ${flags.join(" ")}`.trim();
}

function readFile(name: string): string {
  return `readFileSync(${JSON.stringify(`./${name}`)})`;
}
