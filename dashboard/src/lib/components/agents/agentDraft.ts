import type { DashboardAgent, DashboardAgentInput } from "@nl-types";
import type { SkillIndexItem } from "$lib/api/skills";
import type { McpServer, ToolSummary } from "$lib/api/tools";

/**
 * The agent form's working copy and the helpers around it: what a blank agent looks like, how a saved
 * agent becomes a draft, what goes on the wire, and whether the draft differs from what the server holds.
 */

export const DEFAULT_TEMPERATURE = 0.7;

export function emptyDraft(provider = ""): DashboardAgentInput {
  return {
    name: "",
    description: "",
    systemPrompt: "",
    provider,
    model: undefined,
    temperature: DEFAULT_TEMPERATURE,
    tools: [],
    mcpServers: [],
    skills: [],
    collections: [],
    hitl: false,
  };
}

export function draftFrom(agent: DashboardAgent): DashboardAgentInput {
  return {
    name: agent.name,
    description: agent.description ?? "",
    systemPrompt: agent.systemPrompt,
    provider: agent.provider,
    model: agent.model,
    temperature: agent.temperature ?? DEFAULT_TEMPERATURE,
    tools: [...agent.tools],
    mcpServers: [...agent.mcpServers],
    skills: [...agent.skills],
    collections: [...agent.collections],
    hitl: agent.hitl,
  };
}

/** What goes on the wire: trimmed strings, empty optionals dropped, lists de-duplicated. */
export function toInput(draft: DashboardAgentInput): DashboardAgentInput {
  const description = draft.description?.trim();
  const model = draft.model?.trim();
  return {
    name: draft.name.trim(),
    ...(description ? { description } : {}),
    systemPrompt: draft.systemPrompt,
    provider: draft.provider,
    ...(model ? { model } : {}),
    temperature: draft.temperature,
    tools: unique(draft.tools),
    mcpServers: unique(draft.mcpServers),
    skills: unique(draft.skills),
    collections: unique(draft.collections),
    hitl: draft.hitl,
  };
}

/** Stable text of the wire form, so two drafts compare as equal when they would save the same thing. */
export function fingerprint(draft: DashboardAgentInput): string {
  return JSON.stringify(toInput(draft));
}

export type DraftProblem = { field: "name" | "provider"; message: string };

export function validate(draft: DashboardAgentInput): DraftProblem[] {
  const problems: DraftProblem[] = [];
  if (!draft.name.trim()) problems.push({ field: "name", message: "Give the agent a name." });
  if (!draft.provider) problems.push({ field: "provider", message: "Choose a provider." });
  return problems;
}

/** The SDK/CLI id for an agent that has none yet. */
export function slugify(name: string): string {
  return (
    name
      .toLowerCase()
      .trim()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "") || "agent"
  );
}

export function toggle(list: string[], value: string, on: boolean): string[] {
  if (on) return list.includes(value) ? list : [...list, value];
  return list.filter((v) => v !== value);
}

function unique(list: string[]): string[] {
  return [...new Set(list)];
}

/** One remote list the form offers as checkboxes, with its own loading and error state. */
export type OptionList<T> = { items: T[]; loading: boolean; error: string | null };

export type AgentOptionLists = {
  tools: OptionList<ToolSummary>;
  mcp: OptionList<McpServer>;
  skills: OptionList<SkillIndexItem>;
};

export function emptyOptionLists(): AgentOptionLists {
  return {
    tools: { items: [], loading: true, error: null },
    mcp: { items: [], loading: true, error: null },
    skills: { items: [], loading: true, error: null },
  };
}

/** A row of a checkbox list: the stored id, what to show, and whether the server still knows it. */
export type CheckItem = {
  id: string;
  label: string;
  hint?: string;
  status?: { tone: "ok" | "warn" | "err" | "live" | "neutral"; label: string };
  /** On the agent but not in the server's list — kept visible so it can be unticked knowingly. */
  missing?: boolean;
};

/** Tool names the selected MCP servers provide, from the registry's `source` stamp. */
export function toolsOfServers(tools: ToolSummary[], servers: string[]): string[] {
  if (servers.length === 0) return [];
  return tools.filter((t) => servers.includes(t.source)).map((t) => t.name);
}
