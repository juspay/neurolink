/**
 * What the harness keeps of what it observed, and how two records are compared.
 * No file, process or network access. README.md has each rule.
 */
import { parsed, replyBody, type ScriptedReply } from "./fakeProvider.js";

/**
 * `HonoServerAdapter` wraps a JSON reply in `{ data, metadata }`. The
 * `neurolink proxy` command serves the same route without that envelope, which
 * is what an OpenAI client can read, so the record holds `data`. Another
 * server's reply is never unwrapped.
 */
export function unwrapEnvelope(body: unknown): unknown {
  const envelope = body as {
    data?: unknown;
    metadata?: { requestId?: unknown };
  };
  return envelope?.data !== undefined &&
    envelope.metadata?.requestId &&
    Object.keys(envelope).length === 2
    ? envelope.data
    : body;
}

/**
 * Set by the HTTP library or by `HonoServerAdapter`'s security, CORS and rate limit
 * defaults (rate limit headers included), not by the route. Every other header is recorded.
 */
const IGNORED_RESPONSE_HEADERS = new Set([
  "date",
  "content-length",
  "connection",
  "keep-alive",
  "transfer-encoding",
  "vary",
  "cross-origin-opener-policy",
  "cross-origin-resource-policy",
  "origin-agent-cluster",
  "referrer-policy",
  "strict-transport-security",
  "x-content-type-options",
  "x-ratelimit-limit",
  "x-ratelimit-remaining",
  "x-ratelimit-reset",
  "x-dns-prefetch-control",
  "x-download-options",
  "x-frame-options",
  "x-permitted-cross-domain-policies",
  "x-xss-protection",
]);

type FieldLines = { before: number; lines: string[]; alone: boolean };

/**
 * The data of each server-sent event. Lines may end in CRLF, LF or CR, and one
 * event may hold several `data:` lines. Comments (timed keep-alives) are
 * dropped. Any other line is kept in `lines`, apart from the data, so that data
 * with the same text cannot pass for it, one entry for each block: `before` is
 * the number of the event it precedes, and `alone` says the block had no data. A blank line ends an event:
 * what follows the last one is no event, and is returned as `unterminated`.
 */
export function parseEvents(text: string): {
  events: unknown[];
  lines?: FieldLines[];
  unterminated?: string;
} {
  // One line ending at a time: a pattern for two would read a single CRLF as a
  // blank line.
  const lines = text.split(/\r\n|\r|\n/);
  // What follows the last line ending is a line only if it holds something.
  const last = lines.pop();
  const events: unknown[] = [];
  const fields: FieldLines[] = [];
  let frame: string[] = [];
  for (const line of lines) {
    if (line) {
      if (!line.startsWith(":")) {
        frame.push(line);
      }
      continue;
    }
    const data = frame
      .filter((item) => item.startsWith("data:"))
      .map((item) => item.slice(5).replace(/^ /, ""));
    const other = frame.filter((item) => !item.startsWith("data:"));
    if (other.length) {
      fields.push({
        before: events.length,
        lines: other,
        alone: !data.length,
      });
    }
    if (data.length) {
      events.push(parsed(data.join("\n")));
    }
    frame = [];
  }
  // The empty last piece shows that the text ended with a line ending.
  const tail = last?.startsWith(":") ? "" : (last ?? "");
  const rest = frame.length || tail ? [...frame, tail] : [];
  return {
    events,
    ...(fields.length ? { lines: fields } : {}),
    ...(rest.length ? { unterminated: rest.join("\n") } : {}),
  };
}

/** What a case itself put into the run. None of it is the runtime's making. */
export type Scripted = {
  strings: Set<string>;
  numbers: Set<number>;
  headers: Map<string, Set<string>>;
};

export function scriptedBy(parityCase: {
  replies: ScriptedReply[];
  input: unknown;
}): Scripted {
  const strings = new Set<string>();
  const numbers = new Set<number>();
  const collect = (value: unknown) => {
    if (typeof value === "number") {
      numbers.add(value);
    } else if (typeof value === "string") {
      strings.add(value);
      // A frame or a body may be written as JSON text.
      if (/^\s*[[{]/.test(value)) {
        try {
          collect(JSON.parse(value));
        } catch {
          // Not JSON after all.
        }
      }
      // Or as the text of a whole event stream.
      if (/^data:/m.test(value)) {
        parseEvents(`${value}\n\n`).events.forEach(collect);
      }
    } else if (value && typeof value === "object") {
      Object.values(value).forEach(collect);
    }
  };
  collect(parityCase.replies);
  collect(parityCase.input);
  // The bytes the provider sends, with `{i}` filled in.
  parityCase.replies.map(replyBody).forEach(collect);
  const headers = new Map<string, Set<string>>();
  for (const reply of parityCase.replies) {
    for (const [name, value] of Object.entries(reply.headers ?? {})) {
      const key = name.toLowerCase();
      headers.set(key, (headers.get(key) ?? new Set()).add(String(value)));
    }
  }
  return { strings, numbers, headers };
}

/**
 * The reply headers of a record. A header on the ignored list is kept only when
 * it carries a value the scripted provider sent under that name: the route is
 * passing it on. Every value of a repeated header is kept.
 */
export function recordHeaders(
  received: Iterable<[string, string]>,
  scripted: Scripted,
): Record<string, string> {
  const headers = new Map<string, string>();
  for (const [name, value] of received) {
    const before = headers.get(name);
    headers.set(name, before === undefined ? value : `${before}, ${value}`);
  }
  return Object.fromEntries(
    [...headers].filter(
      ([name, value]) =>
        !IGNORED_RESPONSE_HEADERS.has(name) ||
        [...(scripted.headers.get(name) ?? [])].some(
          (sent) => value === sent || value.split(", ").includes(sent),
        ),
    ),
  );
}

/**
 * The messages only this JavaScript runtime would produce, each matched whole:
 * a word inside another error's text says nothing about that error.
 */
const RUNTIME_ERRORS: Array<[category: string, message: RegExp]> = [
  [
    "network-cut",
    /^(?:SocketError: )?(?:terminated|other side closed|UND_ERR_[A-Z_]+)(?:: (?:terminated|other side closed))*$/,
  ],
  [
    "invalid-json",
    /^(?:SyntaxError: )?(?:Unexpected end of JSON input|(?:Unexpected token '[^']{1,2}', )?(?:\.\.\.)?"[\s\S]*"(?:\.\.\.)? is not valid JSON)$/,
  ],
];

/** What NeuroLink writes in front of a runtime's message. */
const OWN_PREFIX =
  /^(?:Provider [\w.-]+ failed: )?(?:\[[\w.-]+\] )?(?:Connection error: |[\w.-]+ error: )?/;

/** Fields that carry an error's text, and the two that name its JS class. */
const ERROR_TEXT_FIELDS = [
  "message",
  "code",
  "providerError",
  "modelResponseRaw",
];
const ERROR_CLASS_FIELDS = ["class", "name"];
/** The classes a runtime gives its own errors. */
const RUNTIME_CLASSES = ["Error", "TypeError", "SyntaxError", "SocketError"];

/**
 * The runtime's own wording moves under `runtimeText`, which other runtimes
 * are not compared on, and a `category` takes its place. What NeuroLink wrote
 * stays where it is: a prefix of the message, and then the error's class too.
 * A message that is the runtime's from end to end takes its class with it,
 * unless the class is not one of the runtime's: that error is something else.
 */
function categorise(
  value: Record<string, unknown>,
  scripted: Scripted,
): Record<string, unknown> {
  // `runtimeText` is written here only. One that a runtime sent is compared.
  if ("runtimeText" in value) {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [
        key === "runtimeText" ? "<literal>runtimeText" : key,
        item,
      ]),
    );
  }
  // A runtime may report the category itself; its fields are compared.
  if ("category" in value) {
    return value;
  }
  const foreignClass = ERROR_CLASS_FIELDS.some(
    (field) =>
      typeof value[field] === "string" &&
      !RUNTIME_CLASSES.includes(value[field]),
  );
  const hits = ERROR_TEXT_FIELDS.flatMap((field) => {
    const text = value[field];
    if (typeof text !== "string") {
      return [];
    }
    const prefix = OWN_PREFIX.exec(text)?.[0] ?? "";
    const wording = text.slice(prefix.length);
    // Words the scripted provider sent are not the runtime's.
    const match =
      !scripted.strings.has(text) &&
      !scripted.strings.has(wording) &&
      RUNTIME_ERRORS.find(([, pattern]) => pattern.test(wording));
    if (!match || (field === "message" && !prefix && foreignClass)) {
      return [];
    }
    return [{ field, category: match[0], prefix, wording }];
  });
  if (!hits.length) {
    return value;
  }
  // One error has one category: wording of another one is compared as it is.
  hits.splice(
    0,
    hits.length,
    ...hits.filter(({ category }) => category === hits[0].category),
  );
  const moved = new Map<string, unknown>(
    hits.map(({ field, wording }) => [field, wording]),
  );
  const kept = new Map<string, unknown>(
    hits.flatMap(({ field, prefix }) =>
      prefix ? [[field, prefix] as const] : [],
    ),
  );
  // A thrown error's class is the runtime's when its whole message is.
  if (moved.has("message") && !kept.has("message")) {
    for (const field of ERROR_CLASS_FIELDS) {
      if (field in value) {
        moved.set(field, value[field]);
      }
    }
  }
  return Object.fromEntries([
    ["category", hits[0].category],
    ...Object.entries(value).flatMap(([key, item]) =>
      moved.has(key)
        ? kept.has(key)
          ? [[key, kept.get(key)]]
          : []
        : [[key, item]],
    ),
    [
      "runtimeText",
      Object.fromEntries(
        Object.keys(value)
          .filter((key) => moved.has(key))
          .map((key) => [key, moved.get(key)]),
      ),
    ],
  ]);
}

/** JSON text that does not depend on the order of object keys. */
function canonical(value: unknown): string {
  return JSON.stringify(value, (_key, item) =>
    item && typeof item === "object" && !Array.isArray(item)
      ? Object.fromEntries(
          Object.entries(item).sort(([a], [b]) => (a < b ? -1 : 1)),
        )
      : item,
  );
}

/**
 * Writes a run of 10 or more items that differ only in the fixture's chunk
 * counter `w<i> ` as `{ repeat, from, item }`.
 */
function collapseRepeats(received: unknown[]): unknown[] {
  // An event that already has the collapsed shape must not pass for a run, nor
  // one that already has the wrapper's shape for a wrapped event.
  const items = received.map((item) =>
    item &&
    typeof item === "object" &&
    ["from,item,repeat", "literal"].includes(Object.keys(item).sort().join())
      ? { literal: item }
      : item,
  );
  const out: unknown[] = [];
  for (let i = 0; i < items.length; ) {
    const first = canonical(items[i]);
    const from = Number(first.match(/\bw(\d+) /)?.[1] ?? NaN);
    const template = first.split(`w${from} `).join("w{i} ");
    const nth = (n: number) => template.split("w{i} ").join(`w${from + n} `);
    let length = 1;
    // `nth(0)` differs from the item when it held a literal `w{i} `.
    while (
      template !== first &&
      nth(0) === first &&
      i + length < items.length &&
      canonical(items[i + length]) === nth(length)
    ) {
      length++;
    }
    if (length >= 10) {
      // The record keeps the first item's own key order.
      const item = JSON.stringify(items[i]).split(`w${from} `).join("w{i} ");
      out.push({ repeat: length, from, item: JSON.parse(item) });
    } else {
      out.push(...items.slice(i, i + length));
    }
    i += length;
  }
  return out;
}

/**
 * The only places a runtime puts an id it made, a creation time or an error,
 * as dot-separated paths with `*` for a list index. Everything else, such as
 * model text and tool arguments, is compared as it is.
 */
const REPLY = String.raw`(body|events\.\*)`;
const ID_PATHS = [
  String.raw`${REPLY}\.id`,
  String.raw`${REPLY}\.choices\.\*\.(message|delta)\.tool_calls\.\*\.id`,
  String.raw`requests\.\*\.body\.messages\.\*\.(tool_call_id|tool_calls\.\*\.id)`,
  String.raw`(result\.(toolCalls|toolResults|toolExecutions|events)|toolEvents)\.\*\.toolCallId`,
].map((pattern) => new RegExp(`^${pattern}$`));
const CREATED_PATH = new RegExp(String.raw`^${REPLY}\.created$`);
const ERROR_PATH = new RegExp(
  String.raw`^((body\.)?error|${REPLY}\.(error|metadata))$`,
);
/** The same places once a run of chunks has been collapsed. */
const RECORDED_ERROR_PATH = new RegExp(
  String.raw`^((body\.)?error|events\.\*(\.item)?\.(error|metadata))$`,
);

/** A placeholder, or the mark that says the text after it only looks like one. */
const PLACEHOLDER =
  /<(?=(?:literal|created|present|api-key|upstream|upstream-host|id-\d+)>)/g;

export type Run = {
  upstream: string;
  apiKey: string;
  scripted: Scripted;
  startedAt: number;
};

/**
 * Values that change from run to run. Only a value the runtime made in this
 * run is rewritten: an id the case did not script, a `created` within the
 * run's own time, error wording the provider did not send. Text that already
 * reads as a placeholder is marked, so that it cannot pass for one.
 */
export function normalize(record: unknown, run: Run): unknown {
  const { upstream, apiKey, scripted, startedAt } = run;
  const from = Math.floor(startedAt / 1000) - 1;
  const to = Math.ceil(Date.now() / 1000) + 1;
  // Ids made by the runtime are numbered in order of first appearance, so
  // that two places holding the same id can be told from two different ids.
  const ids = new Map<string, string>();
  const text = (value: string, path: string): string => {
    const marked = value.replace(PLACEHOLDER, "<literal><");
    const prefix = /^(chatcmpl-|call_)[A-Za-z0-9_-]+$/.exec(value)?.[1];
    if (
      prefix &&
      !scripted.strings.has(value) &&
      ID_PATHS.some((pattern) => pattern.test(path))
    ) {
      const numbered = ids.get(value) ?? `${prefix}<id-${ids.size + 1}>`;
      ids.set(value, numbered);
      return numbered;
    }
    if (
      path === "headers.x-request-id" &&
      value &&
      marked === value &&
      !scripted.strings.has(value)
    ) {
      return "<present>";
    }
    const keyed = /^requests\.\*\.headers\./.test(path)
      ? marked.split(apiKey).join("<api-key>")
      : marked;
    // The fake provider's address: a new port for every case.
    return keyed
      .split(upstream)
      .join("<upstream>")
      .split(upstream.replace("http://", ""))
      .join("<upstream-host>");
  };
  const walk = (value: unknown, path: string): unknown => {
    const at = (name: string) => (path ? `${path}.${name}` : name);
    if (typeof value === "string") {
      return text(value, path);
    }
    if (Array.isArray(value)) {
      const items = value.map((item) => walk(item, at("*")));
      return path === "events" ? collapseRepeats(items) : items;
    }
    if (value && typeof value === "object") {
      const out = Object.fromEntries(
        Object.keys(value)
          .sort()
          .map((name) => [
            name,
            walk((value as Record<string, unknown>)[name], at(name)),
          ]),
      );
      // Keep the recorded key order; only the numbering needs a fixed walk.
      const ordered = Object.fromEntries(
        Object.keys(value).map((name) => [name, out[name]]),
      );
      return ERROR_PATH.test(path) ? categorise(ordered, scripted) : ordered;
    }
    return CREATED_PATH.test(path) &&
      typeof value === "number" &&
      Number.isInteger(value) &&
      !scripted.numbers.has(value) &&
      value >= from &&
      value <= to
      ? "<created>"
      : value;
  };
  return walk(record, "");
}

/**
 * `runtimeText` in a categorised error is this runtime's own wording; another
 * runtime (`foreign`) is not held to it. Only the error's text and class are
 * left out: anything else in there, and a property of that name anywhere else,
 * is compared.
 */
export function comparable(
  value: unknown,
  foreign: boolean,
  path = "",
): unknown {
  if (!foreign || !value || typeof value !== "object") {
    return value;
  }
  const at = (name: string) => (path ? `${path}.${name}` : name);
  if (Array.isArray(value)) {
    return value.map((item) => comparable(item, foreign, at("*")));
  }
  const isError = RECORDED_ERROR_PATH.test(path) && "category" in value;
  return Object.fromEntries(
    Object.entries(value).flatMap(([name, item]) => {
      if (
        isError &&
        name === "runtimeText" &&
        item &&
        typeof item === "object"
      ) {
        const kept = Object.entries(item).filter(
          ([key, text]) =>
            typeof text !== "string" ||
            ![...ERROR_TEXT_FIELDS, ...ERROR_CLASS_FIELDS].includes(key),
        );
        return kept.length ? [[name, Object.fromEntries(kept)]] : [];
      }
      return [[name, comparable(item, foreign, at(name))]];
    }),
  );
}

/** Paths at which two JSON values differ. Object key order is ignored. */
export function differences(
  expected: unknown,
  actual: unknown,
  path = "$",
): string[] {
  if (Object.is(expected, actual)) {
    return [];
  }
  if (
    expected &&
    actual &&
    typeof expected === "object" &&
    typeof actual === "object" &&
    Array.isArray(expected) === Array.isArray(actual)
  ) {
    const a = expected as Record<string, unknown>;
    const b = actual as Record<string, unknown>;
    return [...new Set([...Object.keys(a), ...Object.keys(b)])].flatMap((key) =>
      // Only own keys: `__proto__` and the like exist on every object.
      differences(
        Object.hasOwn(a, key) ? a[key] : undefined,
        Object.hasOwn(b, key) ? b[key] : undefined,
        `${path}.${key}`,
      ),
    );
  }
  const show = (v: unknown) => (JSON.stringify(v) ?? "absent").slice(0, 160);
  return [`${path}: expected ${show(expected)}, got ${show(actual)}`];
}
