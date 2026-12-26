/**
 * Coerce arbitrary model text into canonical, syntactically-valid JSON.
 *
 * Used on the text-mode path (providers/models that could not use AI-SDK
 * structured output, e.g. real Gemini + tools). The model hand-writes JSON and
 * frequently mis-escapes the content field (bare newline, unescaped quote,
 * invalid escape like \d). A balanced-brace scan finds the object span; if
 * JSON.parse rejects it, jsonrepair fixes common escaping mistakes; the result
 * is re-serialised with JSON.stringify so downstream consumers always receive
 * valid JSON.
 *
 * NOTE: jsonrepair is a heuristic. On content where a lone backslash is
 * meaningful (regex/script/Windows path) it may drop the backslash, producing
 * valid-but-semantically-altered content. This only affects the residual
 * text-mode path — the primary Vertex+Claude path uses experimental_output and
 * never reaches here. When jsonrepair changes the input we log at debug level
 * so the event is observable.
 */
import { jsonrepair } from "jsonrepair";
import type {
  JsonCoercionResult,
  ScalarRecoveryDecision,
  ValidationSchema,
} from "../../types/index.js";
import { logger } from "../logger.js";
import { nextBalancedJsonSpan } from "./extract.js";

/** True when the schema exposes a Zod-style `safeParse` we can validate with. */
function hasSafeParse(schema: ValidationSchema): boolean {
  return typeof (schema as { safeParse?: unknown }).safeParse === "function";
}

/**
 * The one verdict every schema check reads. A synchronous validator decides,
 * a throwing one `rejects`, and a schema we cannot validate accepts. A promise
 * is not awaited (release never read `validate()`): it is `unknown`, which a
 * gate lets through and ranking does not count, and its rejection is observed.
 */
function schemaVerdict(
  schema: ValidationSchema | undefined,
  value: unknown,
): "accepts" | "rejects" | "unknown" {
  try {
    if (schema && hasSafeParse(schema)) {
      return (
        schema as { safeParse: (v: unknown) => { success: boolean } }
      ).safeParse(value).success
        ? "accepts"
        : "rejects";
    }
    const validate = (schema as { validate?: unknown } | undefined)?.validate;
    if (typeof validate !== "function") {
      // No validator to ask: the one thing checked is the root type a JSON
      // Schema declares, so an object is not published under an array schema.
      return declaredRootAllows(schema, value) ? "accepts" : "rejects";
    }
    const verdict = (validate as (v: unknown) => unknown).call(schema, value);
    // A verdict that is not a recognised `{ success }` (a callback that
    // forgot to return one) is not a yes: unknown, which a gate lets through.
    if (
      verdict === null ||
      (typeof verdict !== "object" && typeof verdict !== "function")
    ) {
      return "unknown";
    }
    if (typeof (verdict as { then?: unknown }).then === "function") {
      const pending = Promise.resolve(verdict);
      void pending.then(undefined, () => undefined);
      // Kept for a caller that can wait (`settledSchemaVerdict`).
      rememberPendingVerdict(schema as object, value, pending);
      return "unknown";
    }
    // A synchronous verdict is this value's verdict now: an older pending one
    // for the same value (a validator may answer either way) no longer speaks.
    forgetPendingVerdict(schema as object, value);
    const success = (verdict as { success?: unknown }).success;
    return success === false
      ? "rejects"
      : success === true
        ? "accepts"
        : "unknown";
  } catch {
    return "rejects";
  }
}

/** The JSON type names a value answers to (`integer` is also a `number`). */
function jsonTypesOf(value: unknown): string[] {
  if (value === null) {
    return ["null"];
  }
  if (Array.isArray(value)) {
    return ["array"];
  }
  if (typeof value === "number") {
    return Number.isInteger(value) ? ["integer", "number"] : ["number"];
  }
  return [typeof value];
}

/**
 * Whether the root `type` a validator-less JSON Schema declares allows this
 * value. A schema that declares none (or is not a plain JSON Schema object)
 * allows everything, as before.
 */
function declaredRootAllows(
  schema: ValidationSchema | undefined,
  value: unknown,
): boolean {
  const json = (schema as { jsonSchema?: unknown } | undefined)?.jsonSchema;
  if (typeof json !== "object" || json === null) {
    return true;
  }
  const declared = [(json as { type?: unknown }).type]
    .flat()
    .filter((type): type is string => typeof type === "string");
  return (
    declared.length === 0 ||
    jsonTypesOf(value).some((type) => declared.includes(type))
  );
}

/** The verdicts an async `validate()` has not settled yet, by schema and value. */
const pendingVerdicts = new WeakMap<
  object,
  {
    byObject: WeakMap<object, Promise<unknown>>;
    scalar?: [unknown, Promise<unknown>];
  }
>();

function rememberPendingVerdict(
  schema: object,
  value: unknown,
  verdict: Promise<unknown>,
): void {
  const entry = pendingVerdicts.get(schema) ?? { byObject: new WeakMap() };
  if (typeof value === "object" && value !== null) {
    entry.byObject.set(value, verdict);
  } else {
    entry.scalar = [value, verdict];
  }
  pendingVerdicts.set(schema, entry);
}

function forgetPendingVerdict(schema: object, value: unknown): void {
  const entry = pendingVerdicts.get(schema);
  if (!entry) {
    return;
  }
  if (typeof value === "object" && value !== null) {
    entry.byObject.delete(value);
  } else if (entry.scalar && Object.is(entry.scalar[0], value)) {
    entry.scalar = undefined;
  }
}

/**
 * The longest an async `validate()` is waited for. A validator that never
 * settles would otherwise hold a turn whose own timers have already ended (a
 * stream with no `turnTimeoutMs`, once its wire stream is done).
 */
export const ASYNC_VALIDATION_MAX_WAIT_MS = 30_000;

/**
 * For a caller that can wait: what the schema's async `validate()` said about
 * this value. `schemaAccepts` cannot await, so it lets such a value through as
 * unknown; an async boundary asks here before it accepts a complete answer.
 * `"none"` when no async verdict is pending (the validator was synchronous and
 * its verdict already stood). `"interrupted"` when `signal` aborts first or
 * the wait outlasts `maxWaitMs`: the value was never checked, so it is not an
 * approval. A validator that throws rejects.
 */
export async function settledSchemaVerdict(
  schema: ValidationSchema | undefined,
  value: unknown,
  signal?: AbortSignal,
  maxWaitMs: number = ASYNC_VALIDATION_MAX_WAIT_MS,
): Promise<"none" | "accepts" | "rejects" | "interrupted"> {
  const entry =
    typeof schema === "object" && schema !== null
      ? pendingVerdicts.get(schema)
      : undefined;
  const pending =
    typeof value === "object" && value !== null
      ? entry?.byObject.get(value)
      : entry?.scalar && Object.is(entry.scalar[0], value)
        ? entry.scalar[1]
        : undefined;
  if (!pending) {
    return "none";
  }
  let onAbort: (() => void) | undefined;
  let waitTimer: ReturnType<typeof setTimeout> | undefined;
  const aborted = new Promise<"aborted">((resolve) => {
    if (signal?.aborted) {
      resolve("aborted");
      return;
    }
    onAbort = () => resolve("aborted");
    signal?.addEventListener("abort", onAbort, { once: true });
    waitTimer = setTimeout(
      () => resolve("aborted"),
      Math.min(Math.max(maxWaitMs, 0), ASYNC_VALIDATION_MAX_WAIT_MS),
    );
  });
  try {
    const settled = await Promise.race([pending, aborted]);
    if (settled === "aborted") {
      return "interrupted";
    }
    return (settled as { success?: unknown } | null)?.success === false
      ? "rejects"
      : "accepts";
  } catch {
    return "rejects";
  } finally {
    if (waitTimer !== undefined) {
      clearTimeout(waitTimer);
    }
    if (onAbort) {
      signal?.removeEventListener("abort", onAbort);
    }
  }
}

/**
 * Does `value` satisfy `schema`? An absent schema and one we cannot validate
 * with accept: callers use this as a gate, not as proof, so an unknown schema
 * must never block a value.
 *
 * Exists so the consumers of coerceJsonToSchema can refuse to publish a
 * recovered value as `structuredData` when the caller's schema rejects it —
 * e.g. a raw *string* under an object schema, which is the shape a truncated
 * response degrades to.
 */
export function schemaAccepts(
  schema: ValidationSchema | undefined,
  value: unknown,
): boolean {
  return schemaVerdict(schema, value) !== "rejects";
}

/**
 * Did the schema itself say yes, right now? Unlike `schemaAccepts`, nothing is
 * a yes by default (no schema, no validator, or a promise all fail), for a
 * value only the schema's own approval may publish, such as `null`.
 */
export function schemaConfirms(
  schema: ValidationSchema | undefined,
  value: unknown,
): boolean {
  return canValidate(schema) && schemaVerdict(schema, value) === "accepts";
}

/** Whether the schema can be asked for a verdict; a throwing `validate` getter cannot. */
function canValidate(schema: ValidationSchema | undefined): boolean {
  try {
    return (
      schema !== undefined &&
      (hasSafeParse(schema) ||
        typeof (schema as { validate?: unknown }).validate === "function")
    );
  } catch {
    return false;
  }
}

/**
 * Recover a JSON *scalar* root (string/number/boolean) from model text. The
 * object/array case is handled by `coerceJsonToSchema`; this covers the
 * residual scalar root after that path returns null. Encapsulates the JSON
 * parsing, the empty-string normalization, and the `schemaAccepts` gate so the
 * same policy cannot drift between consumers. `neurolink.recoverStructuredData`
 * is the only one left; `GenerationHandler.coerceTextMode` was the other until
 * the ai-package path was deleted.
 */
export function recoverScalarRoot(
  text: string,
  schema: ValidationSchema | undefined,
): ScalarRecoveryDecision {
  try {
    const scalar: unknown = JSON.parse(text);
    if (scalar === "") {
      return { kind: "empty" };
    }
    if (scalar === null || scalar === undefined) {
      return { kind: "nullish" };
    }
    if (schemaAccepts(schema, scalar)) {
      return { kind: "accepted", value: scalar };
    }
    return { kind: "rejected", value: scalar };
  } catch {
    return { kind: "not-json" };
  }
}

/**
 * Parse `candidate` as JSON, repairing common escaping mistakes on failure.
 * Returns the parsed value plus whether jsonrepair had to alter the text.
 */
function parseOrRepair(
  candidate: string,
): { value: unknown; repaired: boolean } | undefined {
  try {
    return { value: JSON.parse(candidate), repaired: false };
  } catch {
    // fall through to repair
  }
  try {
    const repaired = jsonrepair(candidate);
    const value = JSON.parse(repaired);
    if (repaired !== candidate && logger.shouldLog("debug")) {
      logger.debug("[coerceJsonToSchema] jsonrepair altered model output", {
        originalLength: candidate.length,
        repairedLength: repaired.length,
      });
    }
    return { value, repaired: repaired !== candidate };
  } catch {
    return undefined;
  }
}

/** Bounds the recursive nested-string unwrap against pathological inputs. */
const MAX_NESTED_UNWRAP_DEPTH = 6;

/** Bounds the structural back-off when salvaging a truncated root object. */
const MAX_SALVAGE_TRIMS = 8;

/**
 * Last-resort recovery for output cut off mid-JSON: walk the unclosed root span
 * backwards to successively earlier structural boundaries (`,` / `}` / `]`) and
 * re-attempt parse+repair at each one. Truncation can land somewhere jsonrepair
 * cannot close on its own (inside an escape, a half-written key, a dangling
 * separator); dropping back to the last completed field gives it a repairable
 * prefix. Returns a PARTIAL object — the fields the model did finish — so a
 * truncated response degrades to an incomplete object rather than to raw text.
 */
function salvageTruncatedRoot(span: string): unknown | undefined {
  let candidate = span;
  for (let i = 0; i < MAX_SALVAGE_TRIMS && candidate.length > 1; i++) {
    const cut = Math.max(
      candidate.lastIndexOf(","),
      candidate.lastIndexOf("}"),
      candidate.lastIndexOf("]"),
    );
    if (cut <= 0) {
      break;
    }
    candidate = candidate.slice(0, cut);
    const outcome = parseOrRepair(candidate);
    if (
      outcome !== undefined &&
      outcome.value !== null &&
      typeof outcome.value === "object"
    ) {
      return outcome.value;
    }
  }
  return undefined;
}

/**
 * Recursively replace any string-valued field whose content is itself a JSON
 * object/array with the parsed value. Models sometimes double-encode a NESTED
 * field — e.g. `{ "attachment": "{\"k\":1}" }` instead of
 * `{ "attachment": { "k": 1 } }` — which fails schema validation even though the
 * intended object is right there. (`coerceJsonToSchema` already unwraps a
 * stringified TOP-LEVEL object; this handles the nested case.)
 *
 * A parsed string is NOT re-descended into: its own string fields (e.g. an
 * attachment's `content`) are the model's intended values and must be left
 * alone. Recursion only walks already-structural objects/arrays to find
 * stringified fields anywhere in the tree. Returns a NEW value (never mutates
 * the input) plus whether anything changed, so the caller can skip a redundant
 * re-validation when nothing was unwrapped. Callers MUST re-validate the result
 * against the schema — that gate is what keeps an over-eager unwrap (a field
 * that should stay a string) from being accepted.
 */
function deepUnwrapJsonStrings(
  value: unknown,
  depth = 0,
): { value: unknown; changed: boolean } {
  if (depth > MAX_NESTED_UNWRAP_DEPTH) {
    return { value, changed: false };
  }
  if (typeof value === "string") {
    const s = value.trim();
    const looksJson =
      (s.startsWith("{") && s.endsWith("}")) ||
      (s.startsWith("[") && s.endsWith("]"));
    if (looksJson) {
      try {
        const parsed: unknown = JSON.parse(s);
        if (parsed !== null && typeof parsed === "object") {
          // Parsed one stringified layer. Do NOT descend into `parsed` — its
          // own string fields are intended values, not double-encodings.
          return { value: parsed, changed: true };
        }
      } catch {
        // not JSON — leave the string as-is
      }
    }
    return { value, changed: false };
  }
  if (Array.isArray(value)) {
    let changed = false;
    const out = value.map((item) => {
      const r = deepUnwrapJsonStrings(item, depth + 1);
      if (r.changed) {
        changed = true;
      }
      return r.value;
    });
    return { value: changed ? out : value, changed };
  }
  if (value !== null && typeof value === "object") {
    let changed = false;
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      const r = deepUnwrapJsonStrings(v, depth + 1);
      if (r.changed) {
        changed = true;
      }
      // Define, never assign: `out[k] = …` with a model-supplied key of
      // `__proto__` invokes the prototype setter and swaps `out`'s prototype
      // for the model's object, so fields hidden from `Object.keys` read back
      // through property access. `JSON.parse` creates such a key as an own
      // data property, and this keeps it one.
      Object.defineProperty(out, k, {
        value: r.value,
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
    return { value: changed ? out : value, changed };
  }
  return { value, changed: false };
}

/**
 * Try to produce canonical JSON from `text`. Returns null when no JSON object
 * could be recovered (caller should then keep the raw text).
 *
 * When `schema` is a Zod schema, candidates that satisfy it are preferred; a
 * syntactically-valid-but-schema-failing object is still returned (we guarantee
 * JSON *validity*, leaving schema/content checks to the caller's own pipeline).
 */
export function coerceJsonToSchema(
  text: string,
  schema?: ValidationSchema,
): JsonCoercionResult | null {
  if (typeof text !== "string" || text.trim().length === 0) {
    return null;
  }

  // Ordered candidate substrings, best-formed first:
  //  1. every balanced object/array span (clean, common case)
  //  2. first "{" or "[" to last "}" or "]" (drops surrounding prose; lets
  //     jsonrepair fix escaping inside) — root ARRAYS matter for array schemas
  //  3. first "{" or "[" to end of text (TRUNCATED output —
  //     finishReason=length — where the closing bracket was cut off;
  //     jsonrepair closes it)
  // `truncated` marks a candidate that could only come from output cut short:
  // the first-open-to-end span, and — when the ROOT bracket never closes —
  // every other candidate too, since all of them are then partial views of an
  // unfinished document.
  //
  // `rootAligned` marks candidates that start at the document's first opening
  // bracket, i.e. at the real root. Candidates are ordered root-aligned FIRST.
  // On truncated output the root brace never balances, so the balanced scan
  // walks on and matches brackets that live INSIDE a string value (`[step 1]`
  // in a shell script, say) — a syntactically fine but semantically bogus
  // array. Preferring the root keeps the partial real object ahead of that.
  const candidates: Array<{
    text: string;
    truncated: boolean;
    rootAligned: boolean;
  }> = [];
  const openIndexes = [text.indexOf("{"), text.indexOf("[")].filter(
    (i) => i >= 0,
  );
  const firstOpen = openIndexes.length > 0 ? Math.min(...openIndexes) : -1;
  let rootClosed = false;
  let searchFrom = 0;
  for (;;) {
    const found = nextBalancedJsonSpan(text, searchFrom);
    if (!found) {
      break;
    }
    const start = found.end - found.span.length;
    if (start === firstOpen) {
      rootClosed = true;
    }
    candidates.push({
      text: found.span,
      truncated: false,
      rootAligned: start === firstOpen,
    });
    searchFrom = found.end;
  }
  // No balanced span starts at the root bracket → the document is unclosed.
  const rootUnclosed = firstOpen >= 0 && !rootClosed;
  const lastClose = Math.max(text.lastIndexOf("}"), text.lastIndexOf("]"));
  if (firstOpen >= 0 && lastClose > firstOpen) {
    candidates.push({
      text: text.slice(firstOpen, lastClose + 1),
      truncated: rootUnclosed,
      rootAligned: true,
    });
  }
  if (firstOpen >= 0) {
    candidates.push({
      text: text.slice(firstOpen),
      truncated: true,
      rootAligned: true,
    });
  }

  // JSON-string-literal wrapper: some providers double-encode and return the
  // object as a JSON *string* (e.g. `"{\"k\":1}"`). Unwrap one layer and add
  // the inner text's balanced spans as candidates so the object is recovered.
  const literal = text.trim();
  if (literal.length > 1 && literal.startsWith('"') && literal.endsWith('"')) {
    try {
      const inner: unknown = JSON.parse(literal);
      if (typeof inner === "string") {
        let innerFrom = 0;
        for (;;) {
          const innerSpan = nextBalancedJsonSpan(inner, innerFrom);
          if (!innerSpan) {
            break;
          }
          candidates.push({
            text: innerSpan.span,
            truncated: false,
            rootAligned: false,
          });
          innerFrom = innerSpan.end;
        }
      }
    } catch {
      // not a string literal — ignore
    }
  }

  // Stable partition: root-aligned candidates first. Only the ORDER changes —
  // no candidate is dropped — so the multi-object "prefer the most complete
  // schema-valid candidate" selection below is unaffected (it is order
  // independent), while the unschema'd first-parseable-wins path and the
  // `firstValid` fallback now favour the document's real root.
  const ordered = [
    ...candidates.filter((c) => c.rootAligned),
    ...candidates.filter((c) => !c.rootAligned),
  ];

  let firstValid:
    | {
        value: unknown;
        repaired: boolean;
        truncated: boolean;
        rootAligned: boolean;
      }
    | undefined;
  const schemaValid: Array<{
    value: unknown;
    repaired: boolean;
    truncated: boolean;
    rootAligned: boolean;
  }> = [];
  const hasSchema = canValidate(schema);
  const seen = new Set<string>();
  for (const candidate of ordered) {
    if (seen.has(candidate.text)) {
      continue;
    }
    seen.add(candidate.text);
    const outcome = parseOrRepair(candidate.text);
    if (
      outcome === undefined ||
      outcome.value === null ||
      typeof outcome.value !== "object"
    ) {
      continue;
    }
    const record = {
      value: outcome.value,
      repaired: outcome.repaired,
      truncated: candidate.truncated,
      rootAligned: candidate.rootAligned,
    };
    if (firstValid === undefined) {
      firstValid = record;
    }
    if (!hasSchema) {
      // No Zod schema to discriminate — first parseable object wins.
      break;
    }
    if (schemaVerdict(schema, outcome.value) === "accepts") {
      schemaValid.push(record);
    } else {
      // The model may have double-encoded a NESTED field as a JSON string
      // (e.g. `{"attachment":"{...}"}` instead of `{"attachment":{...}}`),
      // which fails validation even though the intended object is present.
      // Unwrap stringified object/array fields and re-validate before giving
      // up — the safeParse gate rejects any over-eager unwrap.
      const unwrapped = deepUnwrapJsonStrings(outcome.value);
      if (
        unwrapped.changed &&
        unwrapped.value !== null &&
        typeof unwrapped.value === "object" &&
        schemaVerdict(schema, unwrapped.value) === "accepts"
      ) {
        schemaValid.push({
          value: unwrapped.value,
          repaired: true,
          truncated: candidate.truncated,
          rootAligned: candidate.rootAligned,
        });
      } else if (
        // Single-element array wrapper: for an OBJECT schema, models sometimes
        // return `[{...}]` instead of `{...}` (seen on the native Anthropic
        // path under escaping stress). Unwrap a lone object element and
        // re-validate — the safeParse gate rejects an incorrect unwrap, so an
        // array schema (which validates the array directly above) is untouched.
        Array.isArray(outcome.value) &&
        outcome.value.length === 1 &&
        outcome.value[0] !== null &&
        typeof outcome.value[0] === "object" &&
        !Array.isArray(outcome.value[0]) &&
        schemaVerdict(schema, outcome.value[0]) === "accepts"
      ) {
        schemaValid.push({
          value: outcome.value[0],
          repaired: true,
          truncated: candidate.truncated,
          rootAligned: candidate.rootAligned,
        });
      }
    }
  }

  // Among schema-valid candidates prefer the MOST COMPLETE one. With nullable
  // fields a lean object (e.g. `{summary, attachment: null}`) validates
  // alongside the full object, so breaking on the first match would drop the
  // richer payload (the classic preamble-then-real-answer case). Pick the
  // candidate whose serialized form carries the most content.
  const schemaMatch =
    schemaValid.length > 0
      ? schemaValid.reduce((best, cur) =>
          JSON.stringify(cur.value).length > JSON.stringify(best.value).length
            ? cur
            : best,
        )
      : undefined;

  let chosen = schemaMatch ?? firstValid;
  // Salvage the root when the document is unclosed AND nothing trustworthy came
  // out of it: either nothing parsed at all, or the only parseable candidate is
  // a bracket pair scraped from INSIDE a string value (not root-aligned, not
  // schema-valid) — the `["step 1"]`-from-a-shell-script case. Backing off to
  // the last completed field yields a PARTIAL OBJECT flagged `truncated`,
  // instead of a bogus value or raw text degrading to a string.
  if (
    rootUnclosed &&
    schemaMatch === undefined &&
    (chosen === undefined || !chosen.rootAligned)
  ) {
    const salvaged = salvageTruncatedRoot(text.slice(firstOpen));
    if (salvaged !== undefined) {
      logger.debug("[coerceJsonToSchema] salvaged a partial truncated object", {
        textLength: text.length,
      });
      chosen = {
        value: salvaged,
        repaired: true,
        truncated: true,
        rootAligned: true,
      };
    } else if (chosen !== undefined) {
      // Nothing salvageable, but we still know the output was truncated —
      // never report a candidate scraped from a truncated document as complete.
      chosen = { ...chosen, truncated: true };
    }
  }
  if (chosen === undefined) {
    return null;
  }
  return {
    content: JSON.stringify(chosen.value),
    structuredData: chosen.value,
    repaired: chosen.repaired,
    truncated: chosen.truncated,
  };
}
