import type {
  DashboardKnowledgeCollection,
  DashboardKnowledgeCollectionInput,
  DashboardKnowledgeQueryRequest,
} from "@nl-types";
import { q, sh } from "$lib/utils/code";

/**
 * "Show as code" for Knowledge: the `rag` option on `generate()` that builds the same collection from
 * files, the `RAGPipeline` for a retrieval-only query, and the real `neurolink rag` subcommands
 * (`chunk`, `index`, `query` — src/cli/commands/rag.ts). Nothing here is invented: every flag exists.
 */

type CollectionLike = DashboardKnowledgeCollectionInput & { documentNames?: string[] };

function fileList(names: string[] | undefined): string {
  const list = names && names.length ? names : ["./docs/guide.md"];
  return `[${list.map((n) => q(n.startsWith("./") ? n : `./${n}`)).join(", ")}]`;
}

/** `generate({ rag })` — the shortcut path: files in, a `search_knowledge_base` tool the model can call. */
export function ragGenerateSdkCode(
  collection: CollectionLike,
  topK: number,
  query?: string,
): string {
  const lines = [
    `import { NeuroLink } from "@juspay/neurolink";`,
    ``,
    `const neurolink = new NeuroLink();`,
    `const result = await neurolink.generate({`,
    `  input: { text: ${q(query?.trim() || "What does the policy say about partial refunds?")} },`,
    `  rag: {`,
    `    files: ${fileList(collection.documentNames)},`,
    `    strategy: ${q(collection.strategy)},`,
    `    chunkSize: ${collection.chunkSize},`,
    `    chunkOverlap: ${collection.chunkOverlap},`,
    `    topK: ${topK},`,
  ];
  if (collection.embeddingProvider)
    lines.push(`    embeddingProvider: ${q(collection.embeddingProvider)},`);
  if (collection.embeddingModel) lines.push(`    embeddingModel: ${q(collection.embeddingModel)},`);
  lines.push(`  },`, `});`, ``, `console.log(result.content);`);
  return lines.join("\n");
}

/** `RAGPipeline` — the full path a collection stands for: ingest once, query without generation. */
export function ragPipelineSdkCode(
  collection: DashboardKnowledgeCollection | CollectionLike,
  request: DashboardKnowledgeQueryRequest,
): string {
  const indexName = "indexName" in collection ? collection.indexName : "my-collection";
  const options = [`topK: ${request.topK ?? 5}`, `generate: false`];
  if (request.hybrid) options.push(`hybrid: true`);
  if (request.rerank) options.push(`rerank: true`);
  if (request.graph) options.push(`graph: true`);
  return [
    `import { RAGPipeline } from "@juspay/neurolink";`,
    ``,
    `const pipeline = new RAGPipeline({`,
    `  indexName: ${q(indexName)},`,
    `  embeddingModel: { provider: ${q(collection.embeddingProvider ?? "openai")}${collection.embeddingModel ? `, modelName: ${q(collection.embeddingModel)}` : ""} },`,
    `  defaultChunkingStrategy: ${q(collection.strategy)},`,
    `  defaultChunkSize: ${collection.chunkSize},`,
    `  defaultChunkOverlap: ${collection.chunkOverlap},`,
    `});`,
    ``,
    `// Ingest once; the dashboard did this when the files were uploaded.`,
    `await pipeline.ingest(${fileList("documentNames" in collection ? collection.documentNames : undefined)});`,
    ``,
    `// Retrieval only: the chunks search_knowledge_base would hand the model, with scores.`,
    `const response = await pipeline.query(${q(request.query || "partial refund limit")}, { ${options.join(", ")} });`,
    `for (const source of response.sources) console.log(source.score.toFixed(3), source.text);`,
  ].join("\n");
}

/** `neurolink rag index` for each file, then `neurolink rag query` — the CLI's own subcommands and flags. */
export function ragCliCode(
  collection: DashboardKnowledgeCollection | CollectionLike,
  request: DashboardKnowledgeQueryRequest,
): string {
  const indexName = "indexName" in collection ? collection.indexName : "my-collection";
  const files =
    "documentNames" in collection && collection.documentNames?.length
      ? collection.documentNames
      : ["./docs/guide.md"];
  const index = files.map((f) =>
    [
      `neurolink rag index ${sh(f.startsWith("./") ? f : `./${f}`)}`,
      `  --indexName ${sh(indexName)}`,
      `  --strategy ${collection.strategy}`,
      `  --maxSize ${collection.chunkSize}`,
      `  --overlap ${collection.chunkOverlap}`,
    ].join(" \\\n"),
  );
  const query = [
    `neurolink rag query ${sh(request.query || "partial refund limit")}`,
    `  --indexName ${sh(indexName)}`,
    `  --topK ${request.topK ?? 5}`,
  ];
  if (request.hybrid) query.push(`  --hybrid`);
  if (request.graph) query.push(`  --graph`);
  return [...index, query.join(" \\\n")].join("\n\n");
}
