import type { DashboardKnowledgeCollectionInput, DashboardKnowledgeStrategy } from "@nl-types";

/**
 * The ten chunking strategies as `getAvailableStrategies()` lists them, with the one-line "best for"
 * from docs/features/rag.md. Defaults are `RAGConfig`'s: recursive, 1000 characters, 200 overlap, topK 5.
 */
export const STRATEGIES: Array<{
  id: DashboardKnowledgeStrategy;
  label: string;
  bestFor: string;
}> = [
  { id: "recursive", label: "Recursive", bestFor: "General documents (the default)" },
  { id: "markdown", label: "Markdown", bestFor: "Documentation, READMEs — keeps headers" },
  { id: "sentence", label: "Sentence", bestFor: "Natural language, Q&A" },
  { id: "token", label: "Token", bestFor: "LLM context optimisation (size in tokens)" },
  { id: "character", label: "Character", bestFor: "Simple text, logs" },
  { id: "html", label: "HTML", bestFor: "Web content" },
  { id: "json", label: "JSON", bestFor: "API responses, config — follows the structure" },
  { id: "latex", label: "LaTeX", bestFor: "Academic papers — preserves math" },
  { id: "semantic", label: "Semantic", bestFor: "Context-aware splitting (needs an embedder)" },
  {
    id: "semantic-markdown",
    label: "Semantic Markdown",
    bestFor: "Knowledge bases (needs an embedder)",
  },
];

export const DEFAULT_CHUNK_SIZE = 1000;
export const DEFAULT_CHUNK_OVERLAP = 200;
export const DEFAULT_TOP_K = 5;
export const MIN_CHUNK_SIZE = 100;
export const MAX_CHUNK_SIZE = 4000;

export function strategyLabel(id: DashboardKnowledgeStrategy): string {
  return STRATEGIES.find((s) => s.id === id)?.label ?? id;
}

/** `getRecommendedStrategy(mimeType)` as the SDK maps it; `recursive` for anything else. */
export function recommendedStrategy(mimeType: string, name = ""): DashboardKnowledgeStrategy {
  const lower = `${mimeType} ${name}`.toLowerCase();
  if (lower.includes("markdown") || /\.(md|markdown)$/.test(lower)) return "markdown";
  if (lower.includes("html")) return "html";
  if (lower.includes("json")) return "json";
  if (lower.includes("latex") || lower.includes("tex")) return "latex";
  return "recursive";
}

export function newCollectionInput(): DashboardKnowledgeCollectionInput {
  return {
    name: "",
    strategy: "recursive",
    chunkSize: DEFAULT_CHUNK_SIZE,
    chunkOverlap: DEFAULT_CHUNK_OVERLAP,
  };
}

/** What still stops the collection from being created, in field order. */
export function collectionProblems(input: DashboardKnowledgeCollectionInput): string[] {
  const problems: string[] = [];
  if (!input.name.trim()) problems.push("Give the collection a name.");
  if (input.chunkOverlap >= input.chunkSize)
    problems.push("Overlap must be smaller than the chunk size.");
  return problems;
}
