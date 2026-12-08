import { api } from "./client";

/** A bundled file of a skill (`SkillResourceRef`): the model reads it on demand through `read_skill_resource`. */
export type SkillResourceRef = { path: string; size?: number };

/** One row of `GET /api/agent/skills`: a SkillDefinition without its instructions (the index view). */
export type SkillIndexItem = {
  id: string;
  name: string;
  displayName?: string;
  description?: string;
  tags?: string[];
  scope?: "global" | "scoped" | string;
  scopeIds?: string[];
  version?: number;
  status?: string;
  createdAt?: string;
  updatedAt?: string;
  resources?: SkillResourceRef[];
  metadata?: Record<string, unknown>;
};

/** `GET /api/agent/skills/:id` — the full SkillDefinition, instructions included. */
export type SkillDefinition = SkillIndexItem & { instructions: string };

type SkillListResponse = { skills: SkillIndexItem[]; count: number };

const BASE = "/api/agent/skills";

/** Native skills the server's SkillsManager holds; 503 when skills are not configured on this server. */
export const skills = {
  list: async (signal?: AbortSignal): Promise<SkillIndexItem[]> =>
    (await api<SkillListResponse>(BASE, { signal })).skills,
  /** By id or exact name, as the server's `SkillsManager.get` resolves it. */
  get: (idOrName: string, signal?: AbortSignal): Promise<SkillDefinition> =>
    api<SkillDefinition>(`${BASE}/${encodeURIComponent(idOrName)}`, { signal }),
};

/** What a person calls the skill; the machine name when it has no display name. */
export function skillLabel(skill: Pick<SkillIndexItem, "name" | "displayName">): string {
  return skill.displayName?.trim() || skill.name;
}
