/**
 * Knowledge endpoints — the dashboard's view of a per-user RAG collection: what `generate({ rag })`
 * builds from files, kept on the server so Chat and Agents attach it by id.
 * Shapes are the `DashboardKnowledge*` block of the server's `types/dashboard.ts`.
 */
import type {
  DashboardKnowledgeCollection,
  DashboardKnowledgeCollectionDetail,
  DashboardKnowledgeCollectionInput,
  DashboardKnowledgeDocument,
  DashboardPage,
  DashboardPageQuery,
  DashboardKnowledgeQueryRequest,
  DashboardKnowledgeQueryResponse,
  DashboardKnowledgeUploadFile,
  DashboardKnowledgeUploadRequest,
} from "@nl-types";
import { api, pageQuery } from "./client";

const BASE = "/api/dashboard/knowledge/collections";
const one = (id: string) => `${BASE}/${encodeURIComponent(id)}`;

export const knowledge = {
  list: () => api<DashboardKnowledgeCollection[]>(BASE),
  get: (id: string) => api<DashboardKnowledgeCollectionDetail>(one(id)),
  create: (input: DashboardKnowledgeCollectionInput) =>
    api<DashboardKnowledgeCollection>(BASE, { method: "POST", body: input }),
  remove: (id: string) => api<void>(one(id), { method: "DELETE" }),
  /** One page of a collection's documents, newest first. */
  documents: (id: string, page: DashboardPageQuery = {}) =>
    api<DashboardPage<DashboardKnowledgeDocument>>(`${one(id)}/documents${pageQuery({ ...page })}`),
  /** Ingest files already read in the browser (see `readUploadFile`); answers the refreshed detail. */
  upload: (id: string, body: DashboardKnowledgeUploadRequest, signal?: AbortSignal) =>
    api<DashboardKnowledgeCollectionDetail>(`${one(id)}/documents`, {
      method: "POST",
      body,
      signal,
    }),
  /** Retrieval only — the chunks `search_knowledge_base` would hand the model, with scores. */
  query: (id: string, body: DashboardKnowledgeQueryRequest, signal?: AbortSignal) =>
    api<DashboardKnowledgeQueryResponse>(`${one(id)}/query`, { method: "POST", body, signal }),
};

const TEXT_TYPES = /^(text\/|application\/(json|xml|x-latex|x-tex|csv))/;
const TEXT_EXTENSIONS = /\.(md|markdown|txt|html?|json|csv|tex|latex|xml|ya?ml|log|rst)$/i;

/** Text documents travel as text, anything else (PDF) as base64 — what the SDK's loaders read. */
export function isTextDocument(file: File): boolean {
  return TEXT_TYPES.test(file.type) || (!file.type && TEXT_EXTENSIONS.test(file.name));
}

export async function readUploadFile(file: File): Promise<DashboardKnowledgeUploadFile> {
  const mimeType = file.type || guessMime(file.name);
  if (isTextDocument(file)) {
    return {
      name: file.name,
      mimeType,
      size: file.size,
      encoding: "text",
      content: await file.text(),
    };
  }
  const bytes = new Uint8Array(await file.arrayBuffer());
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return { name: file.name, mimeType, size: file.size, encoding: "base64", content: btoa(binary) };
}

function guessMime(name: string): string {
  const ext = name.toLowerCase().split(".").pop() ?? "";
  const table: Record<string, string> = {
    md: "text/markdown",
    markdown: "text/markdown",
    txt: "text/plain",
    html: "text/html",
    htm: "text/html",
    json: "application/json",
    csv: "text/csv",
    tex: "text/x-latex",
    latex: "text/x-latex",
    pdf: "application/pdf",
  };
  return table[ext] ?? "application/octet-stream";
}
