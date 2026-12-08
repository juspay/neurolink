// Development mock for the dashboard's Knowledge routes, auto-loaded by dev/mock-api.mjs:
//   GET    /api/dashboard/knowledge/collections            → DashboardKnowledgeCollection[]
//   POST   /api/dashboard/knowledge/collections            → DashboardKnowledgeCollection
//   GET    /api/dashboard/knowledge/collections/:id        → DashboardKnowledgeCollectionDetail
//   DELETE /api/dashboard/knowledge/collections/:id        → null
//   GET    /api/dashboard/knowledge/collections/:id/documents → DashboardPage<DashboardKnowledgeDocument> (?limit=&cursor=)
//   POST   /api/dashboard/knowledge/collections/:id/documents → DashboardKnowledgeCollectionDetail
//   POST   /api/dashboard/knowledge/collections/:id/query  → DashboardKnowledgeQueryResponse
// Shapes are the `DashboardKnowledge*` block of src/lib/types/dashboard.ts. Chunking here is a plain
// character split at the collection's chunkSize/chunkOverlap (the real server runs the named chunker);
// retrieval scores are a term-overlap heuristic in 0–1, deterministic for a query, never an embedding.
import { pageOf } from "./paging.mjs";

const now = () => new Date().toISOString();
const ago = (min) => new Date(Date.now() - min * 60_000).toISOString();
const JSON_TYPE = { "content-type": "application/json; charset=utf-8" };
const STRATEGIES = new Set([
  "character",
  "recursive",
  "sentence",
  "token",
  "markdown",
  "html",
  "json",
  "latex",
  "semantic",
  "semantic-markdown",
]);

function sendData(res, data) {
  res.writeHead(200, JSON_TYPE);
  res.end(JSON.stringify({ data, metadata: { requestId: "mock-knowledge", timestamp: now() } }));
  return true;
}
function sendError(res, status, code, message, details) {
  res.writeHead(status, JSON_TYPE);
  res.end(
    JSON.stringify({
      error: details === undefined ? { code, message } : { code, message, details },
      metadata: { requestId: "mock-knowledge", timestamp: now() },
    }),
  );
  return true;
}

// ---------------------------------------------------------------------------------------------
// Store — two seeded collections so the list, the detail and a query have something to show.
// ---------------------------------------------------------------------------------------------
const REFUND_MD = `# Refund policy

## Eligibility
A payment is eligible for a refund within **14 days** of capture for cards and **7 days** for UPI.
Refunds after the window need a dispute, not a refund call.

## Partial refunds
A partial refund is allowed once per transaction. The remainder must be refunded in full; a second
partial refund is rejected with \`REFUND_PARTIAL_LIMIT\`.

## Timelines
Card refunds settle in 5–7 business days. UPI refunds settle within 24 hours; failures are retried
three times before the merchant is notified.

## Fees
The processing fee is not returned on a refund. Convenience fees charged to the customer are
returned in full.
`;
const DISPUTES_MD = `# Disputes and chargebacks

## Opening a dispute
A customer may dispute a captured payment within 120 days. Evidence is due within 7 days of the
notification; a late submission is treated as accepted.

## Evidence
Accepted evidence: the invoice, delivery proof, customer communication, and the refund history for
the transaction. Screenshots must show the transaction id.

## Outcomes
A dispute is won, lost or withdrawn. A won dispute returns the held amount to the merchant balance
within 3 business days.
`;
const API_JSON = JSON.stringify(
  {
    paths: {
      "/v1/refunds": {
        post: {
          summary: "Create a refund",
          body: { paymentId: "string", amount: "number (minor units)", reason: "string?" },
          errors: ["REFUND_WINDOW_CLOSED", "REFUND_PARTIAL_LIMIT", "PAYMENT_NOT_CAPTURED"],
        },
      },
      "/v1/disputes/{id}/evidence": {
        post: { summary: "Submit evidence", body: { files: "string[]", note: "string?" } },
      },
      "/v1/payments/{id}": { get: { summary: "Fetch a payment with its refunds and disputes" } },
    },
  },
  null,
  2,
);

let seq = 10;
const nextId = (prefix) => `${prefix}_${(seq++).toString(36)}`;

/** Character chunking at the collection's size and overlap; the real server runs the named chunker. */
function chunk(text, size, overlap) {
  const step = Math.max(1, size - Math.min(overlap, size - 1));
  const out = [];
  for (let start = 0; start < text.length; start += step) {
    const piece = text.slice(start, start + size);
    if (!piece.trim()) continue;
    const headers = [...text.slice(0, start + piece.length).matchAll(/^#{1,6}\s+(.+)$/gm)];
    const last = headers.at(-1);
    out.push({ text: piece, header: last ? last[1].trim() : undefined });
    if (start + size >= text.length) break;
  }
  return out;
}

function makeDocument(collection, file, uploadedAt) {
  const text =
    file.encoding === "base64"
      ? `(binary ${file.mimeType}, ${file.size} bytes, extracted text not available in the mock)`
      : file.content;
  const pieces = chunk(text, collection.chunkSize, collection.chunkOverlap);
  const id = nextId("doc");
  return {
    row: {
      id,
      name: file.name,
      mimeType: file.mimeType,
      size: file.size,
      chunks: pieces.length,
      status: "ready",
      uploadedAt,
    },
    chunks: pieces.map((p, i) => ({
      id: `${id}:${i}`,
      text: p.text,
      documentId: id,
      source: file.name,
      chunkIndex: i,
      ...(p.header ? { header: p.header } : {}),
    })),
  };
}

const collections = new Map();

function createCollection(input, createdAt = now()) {
  const id = nextId("col");
  const row = {
    id,
    userId: "g-1",
    name: input.name,
    ...(input.description ? { description: input.description } : {}),
    strategy: input.strategy,
    chunkSize: input.chunkSize,
    chunkOverlap: input.chunkOverlap,
    ...(input.embeddingProvider ? { embeddingProvider: input.embeddingProvider } : {}),
    ...(input.embeddingModel ? { embeddingModel: input.embeddingModel } : {}),
    indexName: `nl_${id}`,
    documents: 0,
    chunks: 0,
    createdAt,
    updatedAt: createdAt,
  };
  const entry = { row, documentList: [], chunks: [] };
  collections.set(id, entry);
  return entry;
}

function ingest(entry, files, uploadedAt = now()) {
  for (const file of files) {
    const { row, chunks } = makeDocument(entry.row, file, uploadedAt);
    entry.documentList.push(row);
    entry.chunks.push(...chunks);
  }
  entry.row.documents = entry.documentList.length;
  entry.row.chunks = entry.chunks.length;
  entry.row.updatedAt = uploadedAt;
}

const seedFile = (name, mimeType, content) => ({
  name,
  mimeType,
  size: Buffer.byteLength(content),
  encoding: "text",
  content,
});

{
  const policy = createCollection(
    {
      name: "Payments policy",
      description: "Refund and dispute policy pages the support agents answer from.",
      strategy: "markdown",
      chunkSize: 320,
      chunkOverlap: 40,
    },
    ago(3 * 24 * 60),
  );
  ingest(policy, [seedFile("refund-policy.md", "text/markdown", REFUND_MD)], ago(3 * 24 * 60));
  ingest(policy, [seedFile("disputes.md", "text/markdown", DISPUTES_MD)], ago(42));

  const apiRef = createCollection(
    {
      name: "API reference",
      description: "The payments API, as JSON, for the Docs QA agent.",
      strategy: "json",
      chunkSize: 240,
      chunkOverlap: 0,
    },
    ago(26 * 60),
  );
  ingest(apiRef, [seedFile("payments-api.json", "application/json", API_JSON)], ago(26 * 60));
}

const detail = (entry) => ({ ...entry.row, documentList: entry.documentList });

// ---------------------------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------------------------
const isRecord = (v) => typeof v === "object" && v !== null && !Array.isArray(v);

function validateCollection(body) {
  const issues = [];
  if (!isRecord(body)) return ["body must be a JSON object"];
  if (typeof body.name !== "string" || !body.name.trim()) issues.push("name is required");
  if (!STRATEGIES.has(body.strategy)) issues.push("strategy must be one of the ten chunkers");
  if (!Number.isInteger(body.chunkSize) || body.chunkSize < 50 || body.chunkSize > 8000)
    issues.push("chunkSize must be an integer between 50 and 8000");
  if (!Number.isInteger(body.chunkOverlap) || body.chunkOverlap < 0)
    issues.push("chunkOverlap must be a non-negative integer");
  else if (Number.isInteger(body.chunkSize) && body.chunkOverlap >= body.chunkSize)
    issues.push("chunkOverlap must be smaller than chunkSize");
  return issues;
}

function validateUpload(body) {
  if (!isRecord(body) || !Array.isArray(body.files) || body.files.length === 0)
    return ["files must be a non-empty array"];
  const issues = [];
  body.files.forEach((f, i) => {
    if (!isRecord(f)) return issues.push(`files[${i}] must be an object`);
    if (typeof f.name !== "string" || !f.name) issues.push(`files[${i}].name is required`);
    if (f.encoding !== "text" && f.encoding !== "base64")
      issues.push(`files[${i}].encoding must be text or base64`);
    if (typeof f.content !== "string") issues.push(`files[${i}].content must be a string`);
    if (typeof f.content === "string" && f.content.length > 8_000_000)
      issues.push(`files[${i}] is over the 8 MB the mock accepts`);
  });
  return issues;
}

// ---------------------------------------------------------------------------------------------
// Retrieval — term overlap with a length prior, so a query about "partial refund" ranks the
// partial-refund chunk first and scores fall off plausibly. Deterministic for a given query.
// ---------------------------------------------------------------------------------------------
const tokens = (s) =>
  s
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, " ")
    .split(/\s+/)
    .filter((w) => w.length > 2);

function score(queryTerms, text) {
  const words = tokens(text);
  if (!words.length || !queryTerms.length) return 0;
  const set = new Set(words);
  let hit = 0;
  for (const t of queryTerms) if (set.has(t) || words.some((w) => w.startsWith(t))) hit += 1;
  const overlap = hit / queryTerms.length;
  const density = Math.min(1, hit / Math.sqrt(words.length)) * 0.4;
  return Math.round(Math.min(0.99, 0.12 + overlap * 0.62 + density) * 1000) / 1000;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------------------------------------
// Router
// ---------------------------------------------------------------------------------------------
const PREFIX = "/api/dashboard/knowledge/collections";

export async function handle(req, res, url, body) {
  const pathname =
    url instanceof URL ? url.pathname : new URL(url ?? req.url ?? "/", "http://127.0.0.1").pathname;
  if (!pathname.startsWith(PREFIX)) return false;
  const rest = pathname.slice(PREFIX.length).split("/").filter(Boolean);

  if (rest.length === 0) {
    if (req.method === "GET")
      return sendData(
        res,
        [...collections.values()].map((e) => e.row),
      );
    if (req.method === "POST") {
      const issues = validateCollection(body);
      if (issues.length)
        return sendError(res, 400, "VALIDATION_ERROR", "Invalid collection", issues);
      if ([...collections.values()].some((e) => e.row.name === body.name.trim()))
        return sendError(
          res,
          409,
          "KNOWLEDGE_NAME_TAKEN",
          `A collection named "${body.name.trim()}" already exists.`,
        );
      const entry = createCollection({ ...body, name: body.name.trim() });
      return sendData(res, entry.row);
    }
    return false;
  }

  const entry = collections.get(decodeURIComponent(rest[0]));
  if (!entry) return sendError(res, 404, "KNOWLEDGE_NOT_FOUND", "No such collection");

  if (rest.length === 1) {
    if (req.method === "GET") return sendData(res, detail(entry));
    if (req.method === "DELETE") {
      collections.delete(entry.row.id);
      return sendData(res, null);
    }
    return false;
  }

  if (rest[1] === "documents" && req.method === "GET") {
    const list = [...entry.documentList].sort((a, b) => (a.uploadedAt < b.uploadedAt ? 1 : -1));
    return sendData(res, pageOf(list, url));
  }

  if (rest[1] === "documents" && req.method === "POST") {
    const issues = validateUpload(body);
    if (issues.length) return sendError(res, 400, "VALIDATION_ERROR", "Invalid upload", issues);
    const overrides = { ...entry.row };
    if (STRATEGIES.has(body.strategy)) overrides.strategy = body.strategy;
    if (Number.isInteger(body.chunkSize)) overrides.chunkSize = body.chunkSize;
    if (Number.isInteger(body.chunkOverlap)) overrides.chunkOverlap = body.chunkOverlap;
    const scoped = { ...entry, row: overrides };
    await sleep(250 + body.files.length * 120);
    ingest(scoped, body.files);
    entry.row.documents = scoped.row.documents;
    entry.row.chunks = scoped.row.chunks;
    entry.row.updatedAt = scoped.row.updatedAt;
    return sendData(res, detail(entry));
  }

  if (rest[1] === "query" && req.method === "POST") {
    if (!isRecord(body) || typeof body.query !== "string" || !body.query.trim())
      return sendError(res, 400, "VALIDATION_ERROR", "query is required");
    const topK = Number.isInteger(body.topK) && body.topK > 0 ? Math.min(body.topK, 50) : 5;
    if (entry.chunks.length === 0)
      return sendError(
        res,
        400,
        "KNOWLEDGE_EMPTY",
        "This collection has no documents yet; upload one before testing retrieval.",
      );
    const terms = tokens(body.query);
    const started = Date.now();
    const hits = entry.chunks
      .map((c) => ({ ...c, score: score(terms, c.text) }))
      .sort((a, b) => b.score - a.score)
      .slice(0, topK);
    await sleep(120 + Math.min(entry.chunks.length, 40) * 4);
    return sendData(res, {
      hits,
      queryTime: Date.now() - started,
      retrievalMethod: body.graph ? "graph" : body.hybrid ? "hybrid" : "vector",
      chunksRetrieved: hits.length,
      reranked: body.rerank === true,
    });
  }

  return false;
}
