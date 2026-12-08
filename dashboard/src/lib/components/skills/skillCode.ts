/**
 * "Show as code" for one skill: reading it from the skills manager, and preloading it into a call so its
 * instructions are in context from the first token instead of waiting for the model to call `use_skill`.
 */
export function skillSdkCode(name: string): string {
  const n = JSON.stringify(name);
  return [
    `import { NeuroLink } from "@juspay/neurolink";`,
    ``,
    `const neurolink = new NeuroLink({`,
    `  skills: { enabled: true, storage: { type: "filesystem", path: "./skills" } },`,
    `});`,
    ``,
    `// The skill as the server holds it (instructions included).`,
    `const skill = await neurolink.getSkillsManager()?.get(${n});`,
    ``,
    `// Load it up front for one call; without preload the model finds it through list_skills / use_skill.`,
    `const result = await neurolink.stream({`,
    `  input: { text: "…" },`,
    `  skills: { preload: [${n}] },`,
    `});`,
  ].join("\n");
}

export function skillCliCode(name: string): string {
  return `neurolink skills show ${shellQuote(name)} --skills-dir ./skills`;
}

function shellQuote(value: string): string {
  return /^[\w.-]+$/.test(value) ? value : `'${value.replace(/'/g, `'\\''`)}'`;
}

/** Bytes as a short human size, for the resource list. */
export function formatBytes(size: number | undefined): string {
  if (size === undefined || !Number.isFinite(size)) return "";
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`;
  return `${(size / (1024 * 1024)).toFixed(1)} MB`;
}
