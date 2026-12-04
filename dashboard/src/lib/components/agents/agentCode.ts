import type { DashboardAgentInput } from "@nl-types";
import { q } from "$lib/utils/code";
import { slugify } from "./agentDraft";

/**
 * "Show as code" for an agent: the SDK call (`createAgent` + `execute`) and the CLI commands that build and
 * run the same agent. Everything shown maps to a real option; what the SDK's AgentDefinition has no field
 * for (MCP servers, skills, the approval switch) is named in a comment rather than invented.
 */

export type AgentCodeContext = { id?: string; message?: string };

export function agentSdkCode(draft: DashboardAgentInput, ctx: AgentCodeContext = {}): string {
  const id = ctx.id ?? slugify(draft.name);
  const fields = [
    `  id: ${q(id)}`,
    `  name: ${q(draft.name || "Untitled agent")}`,
    `  description: ${q(draft.description ?? "")}`,
    `  instructions: ${q(draft.systemPrompt)}`,
  ];
  if (draft.provider) fields.push(`  provider: ${q(draft.provider)}`);
  if (draft.model) fields.push(`  model: ${q(draft.model)}`);
  if (draft.temperature !== undefined) fields.push(`  temperature: ${draft.temperature}`);
  if (draft.tools.length) fields.push(`  tools: ${q(draft.tools)}`);

  const notes: string[] = [];
  if (draft.mcpServers.length) {
    notes.push(
      `// MCP servers ${draft.mcpServers.join(", ")} are registered on the instance; their tools are then callable by name.`,
    );
  }
  if (draft.skills.length)
    notes.push(
      `// Skills ${draft.skills.join(", ")} come from the instance's \`skills\` configuration.`,
    );
  if (draft.hitl)
    notes.push(
      `// "Ask before running tools" is a dashboard run setting; the SDK loop has no equivalent flag.`,
    );

  return [
    `import { NeuroLink } from "@juspay/neurolink";`,
    ``,
    `const neurolink = new NeuroLink();`,
    ...notes,
    `const agent = await neurolink.createAgent({`,
    `${fields.join(",\n")},`,
    `});`,
    ``,
    `const result = await agent.execute(${q(ctx.message ?? "Hello")});`,
    `process.stdout.write(result.content);`,
  ].join("\n");
}

export function agentCliCode(draft: DashboardAgentInput, ctx: AgentCodeContext = {}): string {
  const id = ctx.id ?? slugify(draft.name);
  const create = [
    `neurolink agent create --id ${q(id)} --name ${q(draft.name || "Untitled agent")}`,
    `  --description ${q(draft.description ?? "")}`,
    `  --instructions ${q(draft.systemPrompt)}`,
  ];
  const flags: string[] = [];
  if (draft.provider) flags.push(`--provider ${draft.provider}`);
  if (draft.model) flags.push(`--model ${draft.model}`);
  if (draft.temperature !== undefined) flags.push(`--temperature ${draft.temperature}`);
  if (draft.tools.length) flags.push(`--tools ${draft.tools.join(" ")}`);
  if (flags.length) create.push(`  ${flags.join(" ")}`);
  return `${create.join(" \\\n")}\nneurolink agent run ${id} ${q(ctx.message ?? "Hello")} --stream`;
}
