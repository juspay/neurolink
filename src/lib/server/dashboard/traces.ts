/**
 * `GET /api/dashboard/traces` and `GET /api/dashboard/traces/:traceId`:
 * read-only projections of what the runtime's in-process metrics aggregator
 * holds — `neurolink.getTraces()` (`TraceView`, spans grouped by trace id) —
 * onto the dashboard's `DashboardTraceSummary` / `DashboardTraceDetail`.
 *
 * The aggregator is instance state, always on and never exported: it receives
 * the serialized span of every `generate()`, `stream()` and `decide()` call
 * this server made, up to its retention cap, whether or not an exporter
 * (Langfuse, OTLP) is configured. A span is attributed to a dashboard user by
 * its `user.id` attribute, which the SDK stamps from `context.userId`; a trace
 * is the user's when any of its spans carries their id, and a trace nobody is
 * stamped on belongs to no one and is never shown. Trace ids are not guessable
 * (128-bit), but a request for another user's trace is still a 404, never a
 * 403, so ids cannot be probed.
 *
 * Pure: the functions take `TraceView`s and return JSON; the route owns the
 * session and reads the aggregator.
 */

import type {
  DashboardSpan,
  DashboardSpanAttributeValue,
  DashboardSpanStatus,
  DashboardSpanType,
  DashboardTraceDetail,
  DashboardTraceSummary,
  DashboardTracesPage,
  DashboardTracesPageQuery,
  SpanData,
  TraceView,
} from "../../types/index.js";
import { SpanStatus, SpanType } from "../../types/index.js";
import { decodeCursor, paginate } from "./pagination.js";

/** The attribute the SDK stamps a span's end user on (`ATTR.USER_ID`). */
export const DASHBOARD_TRACE_USER_ATTRIBUTE = "user.id";

export const DASHBOARD_TRACES_DEFAULT_LIMIT = 50;
export const DASHBOARD_TRACES_MAX_LIMIT = 200;

/** Longest attribute string repeated to the browser; prompts and outputs can be long. */
const MAX_ATTRIBUTE_TEXT = 8000;

const SPAN_TYPES: ReadonlySet<string> = new Set<string>(
  Object.values(SpanType),
);

const MODEL_SPAN_TYPES: ReadonlySet<string> = new Set<string>([
  SpanType.MODEL_GENERATION,
  SpanType.MODEL_DECISION,
]);

function attributeOf(span: SpanData, key: string): unknown {
  return (span.attributes as Record<string, unknown>)[key];
}

function stringAttribute(span: SpanData, key: string): string | undefined {
  const value = attributeOf(span, key);
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function numberAttribute(span: SpanData, key: string): number | undefined {
  const value = attributeOf(span, key);
  return typeof value === "number" && Number.isFinite(value)
    ? value
    : undefined;
}

/** The first finite number among several attribute spellings of the same fact. */
function firstNumber(
  span: SpanData,
  keys: readonly string[],
): number | undefined {
  for (const key of keys) {
    const value = numberAttribute(span, key);
    if (value !== undefined) {
      return value;
    }
  }
  return undefined;
}

/** Epoch milliseconds of an ISO timestamp, or NaN when it cannot be read. */
function epochMs(iso: string | undefined): number {
  return iso ? new Date(iso).getTime() : Number.NaN;
}

/** Every span of a trace, root first, the rest in start order. */
export function spansOf(view: TraceView): SpanData[] {
  const children = [...view.childSpans].sort((a, b) => {
    const delta = epochMs(a.startTime) - epochMs(b.startTime);
    return Number.isNaN(delta) ? 0 : delta;
  });
  return [view.rootSpan, ...children];
}

/** The end user a span was recorded for, when the SDK stamped one. */
export function spanUserId(span: SpanData): string | undefined {
  return stringAttribute(span, DASHBOARD_TRACE_USER_ATTRIBUTE);
}

/** Whether any span of the trace was recorded for `userId`. */
export function traceOwnedBy(view: TraceView, userId: string): boolean {
  return spansOf(view).some((span) => spanUserId(span) === userId);
}

function spanStatusOf(span: SpanData): DashboardSpanStatus {
  switch (span.status) {
    case SpanStatus.OK:
      return "ok";
    case SpanStatus.ERROR:
      return "error";
    default:
      return "unset";
  }
}

function spanTypeOf(span: SpanData): DashboardSpanType {
  const type = String(span.type);
  // The enum's values are exactly the wire union; anything else (a span a host
  // recorded with its own type string) is shown as custom.
  return (SPAN_TYPES.has(type) ? type : SpanType.CUSTOM) as DashboardSpanType;
}

/** A span attribute as JSON the browser can render: scalars as they are, anything nested as its JSON text. */
export function attributeValue(
  value: unknown,
): DashboardSpanAttributeValue | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (value === null || typeof value === "boolean") {
    return value;
  }
  if (typeof value === "number") {
    return Number.isFinite(value) ? value : String(value);
  }
  if (typeof value === "string") {
    return value.length > MAX_ATTRIBUTE_TEXT
      ? `${value.slice(0, MAX_ATTRIBUTE_TEXT)}…`
      : value;
  }
  if (typeof value === "bigint") {
    return value.toString();
  }
  try {
    const text = JSON.stringify(value);
    if (typeof text !== "string") {
      return String(value);
    }
    return text.length > MAX_ATTRIBUTE_TEXT
      ? `${text.slice(0, MAX_ATTRIBUTE_TEXT)}…`
      : text;
  } catch {
    return String(value);
  }
}

function attributesOf(
  span: SpanData,
): Record<string, DashboardSpanAttributeValue> {
  const out: Record<string, DashboardSpanAttributeValue> = {};
  for (const [key, raw] of Object.entries(
    span.attributes as Record<string, unknown>,
  )) {
    const value = attributeValue(raw);
    if (value !== undefined) {
      out[key] = value;
    }
  }
  return out;
}

/** When the trace started: the earliest readable span start, else the root's text as given. */
function startedAtOf(spans: readonly SpanData[]): {
  iso: string;
  ms: number;
} {
  let earliest = Number.POSITIVE_INFINITY;
  for (const span of spans) {
    const ms = epochMs(span.startTime);
    if (!Number.isNaN(ms) && ms < earliest) {
      earliest = ms;
    }
  }
  if (earliest === Number.POSITIVE_INFINITY) {
    return { iso: spans[0]?.startTime ?? new Date(0).toISOString(), ms: 0 };
  }
  return { iso: new Date(earliest).toISOString(), ms: earliest };
}

/** First span to last span end, in milliseconds; the view's own figure when no span has a readable clock. */
function durationOf(
  view: TraceView,
  spans: readonly SpanData[],
  startMs: number,
): number {
  let end = Number.NEGATIVE_INFINITY;
  for (const span of spans) {
    const start = epochMs(span.startTime);
    if (Number.isNaN(start)) {
      continue;
    }
    const finish = start + (span.durationMs ?? 0);
    if (finish > end) {
      end = finish;
    }
  }
  if (end === Number.NEGATIVE_INFINITY || startMs === 0) {
    return Math.max(0, Math.round(view.totalDurationMs));
  }
  return Math.max(
    0,
    Math.round(end - startMs),
    Math.round(view.totalDurationMs),
  );
}

/** The trace's model span: the first generation or decision span that names a model, else any span naming one. */
function modelSpanOf(spans: readonly SpanData[]): SpanData | undefined {
  return (
    spans.find(
      (span) =>
        MODEL_SPAN_TYPES.has(String(span.type)) &&
        stringAttribute(span, "ai.model") !== undefined,
    ) ?? spans.find((span) => stringAttribute(span, "ai.model") !== undefined)
  );
}

function sumOver(
  spans: readonly SpanData[],
  keys: readonly string[],
): number | undefined {
  let total: number | undefined;
  for (const span of spans) {
    if (!MODEL_SPAN_TYPES.has(String(span.type))) {
      continue;
    }
    const value = firstNumber(span, keys);
    if (value !== undefined) {
      total = (total ?? 0) + value;
    }
  }
  return total === undefined
    ? undefined
    : Math.round(total * 1_000_000) / 1_000_000;
}

/** One row of the traces list. */
export function summarizeTrace(view: TraceView): DashboardTraceSummary {
  const spans = spansOf(view);
  const root = spans[0];
  const started = startedAtOf(spans);
  const modelSpan = modelSpanOf(spans);
  const provider =
    (modelSpan && stringAttribute(modelSpan, "ai.provider")) ??
    stringAttribute(root, "ai.provider") ??
    stringAttribute(root, "gen_ai.system");
  const model = modelSpan && stringAttribute(modelSpan, "ai.model");
  const tokensIn = sumOver(spans, [
    "ai.tokens.input",
    "gen_ai.usage.input_tokens",
  ]);
  const tokensOut = sumOver(spans, [
    "ai.tokens.output",
    "gen_ai.usage.output_tokens",
  ]);
  const costUsd = sumOver(spans, ["ai.cost.total", "gen_ai.cost_usd"]);
  const site =
    stringAttribute(root, "decision.site") ??
    spans
      .map((span) => stringAttribute(span, "decision.site"))
      .find((value) => value !== undefined);
  return {
    traceId: view.traceId,
    startedAt: started.iso,
    durationMs: durationOf(view, spans, started.ms),
    rootName: root.name,
    ...(provider ? { provider } : {}),
    ...(model ? { model } : {}),
    status: spans.some((span) => span.status === SpanStatus.ERROR)
      ? "error"
      : "ok",
    spanCount: spans.length,
    ...(tokensIn !== undefined ? { tokensIn } : {}),
    ...(tokensOut !== undefined ? { tokensOut } : {}),
    ...(costUsd !== undefined ? { costUsd } : {}),
    ...(site ? { site } : {}),
  };
}

/** The summary plus every span, root first, offsets relative to the trace start. */
export function detailTrace(view: TraceView): DashboardTraceDetail {
  const summary = summarizeTrace(view);
  const spans = spansOf(view);
  const startMs = startedAtOf(spans).ms;
  const projected: DashboardSpan[] = spans.map((span) => {
    const ownStart = epochMs(span.startTime);
    const offset =
      Number.isNaN(ownStart) || startMs === 0
        ? 0
        : Math.max(0, ownStart - startMs);
    return {
      spanId: span.spanId,
      ...(span.parentSpanId ? { parentId: span.parentSpanId } : {}),
      name: span.name,
      type: spanTypeOf(span),
      startOffsetMs: Math.round(offset),
      durationMs: Math.max(0, Math.round(span.durationMs ?? 0)),
      status: spanStatusOf(span),
      ...(span.statusMessage ? { statusMessage: span.statusMessage } : {}),
      attributes: attributesOf(span),
    };
  });
  return { ...summary, spans: projected };
}

/** `GET /traces/:traceId` for `userId`: the detail, or undefined when the trace is not theirs. */
export function findUserTrace(
  views: readonly TraceView[],
  userId: string,
  traceId: string,
): DashboardTraceDetail | undefined {
  const view = views.find(
    (candidate) =>
      candidate.traceId === traceId && traceOwnedBy(candidate, userId),
  );
  return view ? detailTrace(view) : undefined;
}

/**
 * `GET /traces` for `userId`: their traces newest first, filtered, capped.
 * `total` counts their traces before the filters and the cap; `note` explains
 * an empty list so the page can say why rather than show nothing.
 */
export function listUserTraces(
  views: readonly TraceView[],
  userId: string,
  query: DashboardTracesPageQuery,
): DashboardTracesPage {
  const own = views
    .filter((view) => traceOwnedBy(view, userId))
    .map(summarizeTrace)
    .sort((a, b) =>
      a.startedAt < b.startedAt ? 1 : a.startedAt > b.startedAt ? -1 : 0,
    );
  const limit = Math.min(
    DASHBOARD_TRACES_MAX_LIMIT,
    Math.max(1, Math.floor(query.limit ?? DASHBOARD_TRACES_DEFAULT_LIMIT)),
  );
  const filtered = own.filter(
    (trace) =>
      (query.provider === undefined ||
        query.provider === "" ||
        trace.provider === query.provider) &&
      (query.status === undefined || trace.status === query.status),
  );
  // Newest first, then trace id: a total order, so a cursor walk is exact.
  const page = paginate(
    filtered,
    (trace) => [trace.startedAt, trace.traceId],
    ["desc", "asc"],
    limit,
    decodeCursor(query.cursor) ?? undefined,
  );
  const traces = page.items;
  let note: string | undefined;
  if (views.length === 0) {
    note =
      "No spans have been recorded on this server since it started. Traces appear here after a chat, agent or decide call made from this dashboard; they live in memory and do not survive a restart.";
  } else if (own.length === 0) {
    note =
      "No traces are attributed to you yet. Only calls this dashboard made on your behalf carry your user id; calls made by other users or by API clients are not shown.";
  } else if (traces.length === 0 && query.cursor === undefined) {
    note = "None of your traces match the provider and status filters.";
  }
  return {
    traces,
    total: own.length,
    ...(note ? { note } : {}),
    ...(page.nextCursor ? { nextCursor: page.nextCursor } : {}),
  };
}
