/**
 * Local `wrapLanguageModel`.
 *
 * Upstream is a reduce over the middleware array that returns a model whose
 * `doGenerate` / `doStream` route through `transformParams` and the optional
 * `wrapGenerate` / `wrapStream` hooks. Reproduced here so the middleware
 * factory no longer needs the ai package.
 *
 * The OpenAI-compatible streaming path also uses this wrapper. Other native
 * streaming implementations must opt in explicitly; exposing a middleware
 * option or a model-shaped handle alone does not apply the chain.
 */

import type {
  LanguageModelV3,
  LanguageModelV3CallOptions,
  LanguageModelV3GenerateResult,
  LanguageModelV3Middleware,
  LanguageModelV3StreamResult,
  MiddlewareReplayChange,
  MiddlewareReplayRecord,
  MiddlewareReplaySamplingField,
  MiddlewareReplayTool,
} from "../types/index.js";
import { logger } from "../utils/logger.js";
import { ScopedStorage } from "../utils/scopedStorage.js";

/**
 * Records for the call whose error escaped, by layer id, each with when it was
 * attached on the replay clock. A diagnostic view only: generate()'s schema
 * resend does not read it, because an error object can be rethrown by an
 * invocation that sent nothing. The resend replays the records the request
 * itself carried (getSentMiddlewareReplayRecords) instead.
 */
const replayRecords = new WeakMap<
  object,
  Map<
    string,
    { readonly record: MiddlewareReplayRecord; readonly attachedAt: number }
  >
>();

/**
 * Orders layer invocations and the records they attach. A layer that catches
 * an error keeps only the entries attached after it started, which are the
 * ones its own inner layers attached in this invocation. Anything older came
 * from an earlier call that rethrew the same error object.
 */
let replayClock = 0;

/** The records of the layers that took part in the call that threw `error`. */
export const getMiddlewareReplayRecords = (
  error: unknown,
): ReadonlyMap<string, MiddlewareReplayRecord> | undefined => {
  if (typeof error !== "object" || error === null) {
    return undefined;
  }
  const entries = replayRecords.get(error);
  return entries
    ? new Map([...entries].map(([id, entry]) => [id, entry.record]))
    : undefined;
};

/**
 * An async scope that carries replay records for the chain around one base
 * model. The context holds an empty token only: a connection or a timer keeps
 * the context it was made in, so anything held there would outlive the turn.
 * The records sit in WeakMaps by the base model and then the token, and an
 * entry goes when either of them does.
 */
const createRecordScope = () => {
  const tokens = new ScopedStorage<object>();
  const carried = new WeakMap<
    LanguageModelV3,
    WeakMap<object, ReadonlyMap<string, MiddlewareReplayRecord>>
  >();
  return {
    /** Run `run` in a new token that carries `records` for `base`. */
    run: <T>(
      base: LanguageModelV3,
      records: ReadonlyMap<string, MiddlewareReplayRecord>,
      run: () => T,
    ): T => {
      const token = {};
      const below =
        carried.get(base) ??
        new WeakMap<object, ReadonlyMap<string, MiddlewareReplayRecord>>();
      carried.set(base, below.set(token, records));
      return tokens.run(token, run);
    },
    /** What the innermost token carries, if it was made for `base`. */
    get: (
      base: LanguageModelV3,
    ): ReadonlyMap<string, MiddlewareReplayRecord> | undefined => {
      const token = tokens.getStore();
      return token && carried.get(base)?.get(token);
    },
  };
};

/**
 * The replay in effect for one invocation of one chain: the records to apply,
 * by layer id. Keyed by the base model so a call that runs inside the scope
 * through another chain (a nested turn a wrapper starts, another provider)
 * never sees records that are not its own.
 */
const replayScope = createRecordScope();

/**
 * Run `run` with `records` replayed by the chain that wraps `base`: an
 * opted-in layer with a record applies it to its current input instead of
 * calling `transformParams`. Without records, `run` runs as it is.
 */
export const runWithMiddlewareReplay = <T>(
  base: LanguageModelV3,
  records: ReadonlyMap<string, MiddlewareReplayRecord> | undefined,
  run: () => T,
): T =>
  records && records.size > 0 ? replayScope.run(base, records, run) : run();

/**
 * The records of the opted-in layers an invocation has passed through, by
 * layer id, for the chain that wraps `base`: each opted-in layer adds its own
 * before it calls inward. The step adapter reads it when it hands a request
 * to the loop, so a provider failure carries the records of the request that
 * actually went out, not whatever a later invocation attached to the same
 * error object.
 */
const recordScope = createRecordScope();

/**
 * The records of the invocation now calling `base`, or undefined when no
 * opted-in layer of that chain recorded anything.
 */
export const getSentMiddlewareReplayRecords = (
  base: LanguageModelV3,
): ReadonlyMap<string, MiddlewareReplayRecord> | undefined => {
  const records = recordScope.get(base);
  return records && records.size > 0 ? records : undefined;
};

/** The id of a layer that opted in and has a `transformParams` to record. */
const replayLayerId = (
  middleware: LanguageModelV3Middleware,
): string | undefined => {
  if (!middleware.transformParams || !("metadata" in middleware)) {
    return undefined;
  }
  const metadata = middleware.metadata;
  if (
    typeof metadata === "object" &&
    metadata !== null &&
    "schemaResend" in metadata &&
    metadata.schemaResend === "replay-transform" &&
    "id" in metadata &&
    typeof metadata.id === "string"
  ) {
    return metadata.id;
  }
  return undefined;
};

const SAMPLING_NUMBER_FIELDS = [
  "maxOutputTokens",
  "temperature",
  "topP",
  "seed",
  "presencePenalty",
  "frequencyPenalty",
] as const satisfies readonly MiddlewareReplaySamplingField[];

/** Sets an own key, also one named `__proto__`, which assignment would not. */
const setOwn = (
  target: Record<string, unknown>,
  key: string,
  value: unknown,
): void => {
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  });
};

const isPlainObject = (value: object): boolean => {
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
};

/**
 * The built-in values a file or image part holds. Only these exact types: a
 * subclass may carry state that copying would lose.
 */
const isBuiltinLeaf = (value: object): boolean => {
  const proto = Object.getPrototypeOf(value);
  return (
    proto === Uint8Array.prototype ||
    proto === ArrayBuffer.prototype ||
    proto === URL.prototype ||
    proto === Date.prototype ||
    (typeof Buffer === "function" && proto === Buffer.prototype)
  );
};

const copyBuiltinLeaf = (value: object): unknown => {
  if (value instanceof URL) {
    return new URL(value.href);
  }
  if (value instanceof Date) {
    return new Date(value.getTime());
  }
  if (value instanceof ArrayBuffer) {
    return value.slice(0);
  }
  const bytes = value as Uint8Array;
  return Object.getPrototypeOf(bytes) === Uint8Array.prototype
    ? new Uint8Array(bytes)
    : Buffer.from(bytes);
};

/** The bytes of a binary leaf, viewed in place and not copied. */
const bytesOf = (value: Uint8Array | ArrayBuffer): Uint8Array =>
  value instanceof ArrayBuffer ? new Uint8Array(value) : value;

const sameBytes = (a: Uint8Array, b: Uint8Array): boolean => {
  if (a.length !== b.length) {
    return false;
  }
  // Native where there is a Buffer: a prompt can hold tens of megabytes, and
  // this runs on every call.
  if (typeof Buffer === "function" && typeof Buffer.compare === "function") {
    return Buffer.compare(a, b) === 0;
  }
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) {
      return false;
    }
  }
  return true;
};

/** Whether two built-in leaves of one type hold the same content. */
const sameBuiltinLeaf = (a: object, b: object): boolean => {
  if (
    Object.getPrototypeOf(a) !== Object.getPrototypeOf(b) ||
    !isBuiltinLeaf(a)
  ) {
    return false;
  }
  if (a instanceof URL) {
    return a.href === (b as URL).href;
  }
  if (a instanceof Date) {
    return Object.is(a.getTime(), (b as Date).getTime());
  }
  return sameBytes(
    bytesOf(a as Uint8Array | ArrayBuffer),
    bytesOf(b as Uint8Array | ArrayBuffer),
  );
};

/**
 * A copy of a prompt that later edits cannot reach, and whether all of it
 * could be detached. A class instance or a function is kept by identity, and a
 * getter is carried over without being read: either makes the copy partial.
 * Undefined when the prompt cannot be walked at all.
 */
export const detachPrompt = <T>(
  prompt: T,
): { copy: T; whole: boolean } | undefined => {
  const copies = new Map<object, unknown>();
  let whole = true;
  const detach = (value: unknown): unknown => {
    if (value === null || typeof value !== "object") {
      whole &&= typeof value !== "function";
      return value;
    }
    const done = copies.get(value);
    if (done !== undefined) {
      return done;
    }
    if (Array.isArray(value)) {
      const copy: unknown[] = [];
      copies.set(value, copy);
      for (const item of value) {
        copy.push(detach(item));
      }
      return copy;
    }
    if (isPlainObject(value)) {
      const copy: Record<string, unknown> = {};
      copies.set(value, copy);
      for (const key of Object.keys(value)) {
        const property = Object.getOwnPropertyDescriptor(value, key);
        if (property?.get || property?.set) {
          whole = false;
          Object.defineProperty(copy, key, property);
        } else {
          setOwn(copy, key, detach(property?.value));
        }
      }
      return copy;
    }
    if (isBuiltinLeaf(value)) {
      const copy = copyBuiltinLeaf(value);
      copies.set(value, copy);
      return copy;
    }
    whole = false;
    return value;
  };
  try {
    const copy = detach(prompt) as T;
    return { copy, whole };
  } catch {
    return undefined;
  }
};

/**
 * Deep equality for the plain data in call options. Key order does not
 * matter; an absent key differs from one set to `undefined`; anything that is
 * neither an array, a plain object nor a built-in leaf equals only itself.
 * Local rather than node:util's `isDeepStrictEqual`, because the browser build
 * swaps that for a JSON.stringify comparison, which reads a key reorder as a
 * change.
 */
const plainEqual = (
  a: unknown,
  b: unknown,
  comparing = new Map<object, Set<object>>(),
): boolean => {
  if (Object.is(a, b)) {
    return true;
  }
  if (
    typeof a !== "object" ||
    typeof b !== "object" ||
    a === null ||
    b === null
  ) {
    return false;
  }
  // A pair already being compared higher up is assumed equal, so a cycle ends.
  const pending = comparing.get(a) ?? new Set<object>();
  if (pending.has(b)) {
    return true;
  }
  pending.add(b);
  comparing.set(a, pending);
  if (Array.isArray(a) || Array.isArray(b)) {
    return (
      Array.isArray(a) &&
      Array.isArray(b) &&
      a.length === b.length &&
      a.every((item, index) => plainEqual(item, b[index], comparing))
    );
  }
  if (!isPlainObject(a) || !isPlainObject(b)) {
    return sameBuiltinLeaf(a, b);
  }
  const entries = Object.entries(a);
  const other = new Map(Object.entries(b));
  return (
    entries.length === other.size &&
    entries.every(
      ([key, value]) =>
        other.has(key) && plainEqual(value, other.get(key), comparing),
    )
  );
};

/**
 * Whether structuredClone copies the value faithfully: plain data only. Each
 * container is classified once (`known`), so a graph whose nodes share
 * children costs one visit per distinct node rather than one per path; `path`
 * separately treats a cycle as not plain.
 */
const isPlainData = (
  value: unknown,
  known = new Map<object, boolean>(),
  path = new Set<object>(),
): boolean => {
  if (value === null || typeof value !== "object") {
    return typeof value !== "function" && typeof value !== "symbol";
  }
  const settled = known.get(value);
  if (settled !== undefined) {
    return settled;
  }
  if ((!Array.isArray(value) && !isPlainObject(value)) || path.has(value)) {
    return false;
  }
  path.add(value);
  const plain = Object.values(value).every((item) =>
    isPlainData(item, known, path),
  );
  path.delete(value);
  known.set(value, plain);
  return plain;
};

/**
 * Arrays and plain objects copied all the way down; anything else (a class
 * instance, a function) kept by identity, since it cannot be copied
 * faithfully. Shared references and cycles are kept as they are.
 */
const copyContainers = (
  value: unknown,
  copies = new Map<object, unknown>(),
): unknown => {
  if (
    value === null ||
    typeof value !== "object" ||
    (!Array.isArray(value) && !isPlainObject(value))
  ) {
    return value;
  }
  const done = copies.get(value);
  if (done !== undefined) {
    return done;
  }
  if (Array.isArray(value)) {
    const copy: unknown[] = [];
    copies.set(value, copy);
    for (const item of value) {
      copy.push(copyContainers(item, copies));
    }
    return copy;
  }
  const copy: Record<string, unknown> = {};
  copies.set(value, copy);
  for (const [key, item] of Object.entries(value)) {
    setOwn(copy, key, copyContainers(item, copies));
  }
  return copy;
};

/**
 * A detached copy, so a later in-place edit by this layer or an inner one
 * cannot change what was recorded or what a retry replays. Plain data is
 * cloned whole; a value holding a class instance or a function has its arrays
 * and plain objects copied and keeps those by identity.
 */
const snapshot = <T>(value: T): T => {
  try {
    return isPlainData(value)
      ? structuredClone(value)
      : (copyContainers(value) as T);
  } catch {
    // Something structuredClone refuses though it looks plain (a transparent
    // Proxy): copy its containers instead, and failing that keep it as it is.
    // A copy is only for comparing later; it must never fail the call.
    try {
      return copyContainers(value) as T;
    } catch {
      return value;
    }
  }
};

/** Call options an opted-in layer may edit that a replay does not carry. */
const UNREPLAYED_FIELDS = [
  "providerOptions",
  "headers",
  "abortSignal",
  "responseFormat",
] as const satisfies readonly (keyof LanguageModelV3CallOptions)[];

/**
 * A copy of the fields a replay does not carry, taken before
 * `transformParams` runs, so an in-place edit to one is still seen.
 */
const snapshotUnreplayed = (
  params: LanguageModelV3CallOptions,
): Pick<LanguageModelV3CallOptions, (typeof UNREPLAYED_FIELDS)[number]> => ({
  providerOptions: snapshot(params.providerOptions),
  headers: snapshot(params.headers),
  abortSignal: params.abortSignal,
  responseFormat: snapshot(params.responseFormat),
});

/** Layers already warned about by warnUnreplayedEdits, by id, per process. */
const warnedUnreplayed = new Set<string>();

/**
 * One warning per layer, per process, when an opted-in layer edited a field
 * its replay cannot carry: on a schema resend the layer is not called again,
 * so that edit would be lost. Once only, because the edit is usually made on
 * every call and on paths that never resend.
 */
const warnUnreplayedEdits = (
  layerId: string,
  before: Pick<LanguageModelV3CallOptions, (typeof UNREPLAYED_FIELDS)[number]>,
  after: LanguageModelV3CallOptions,
): void => {
  const edited = UNREPLAYED_FIELDS.filter((field) => {
    try {
      return !plainEqual(before[field], after[field]);
    } catch {
      // A diagnostic only: a value that cannot be read is not reported.
      return false;
    }
  });
  if (edited.length > 0 && !warnedUnreplayed.has(layerId)) {
    warnedUnreplayed.add(layerId);
    logger.warn(
      `Middleware '${layerId}' opted in to schemaResend replay and edited ${edited.join(", ")}; these fields are not carried to a schema resend`,
    );
  }
};

/**
 * The prompt a record compares against, or undefined when it could not be read
 * or wholly detached: there is then nothing to compare.
 */
const trackedPrompt = (
  params: LanguageModelV3CallOptions,
): LanguageModelV3CallOptions["prompt"] | undefined => {
  try {
    const detached = detachPrompt(params.prompt);
    return detached?.whole ? detached.copy : undefined;
  } catch {
    // A prompt that throws when read: the layer may still replace it.
    return undefined;
  }
};

/** A copy of what a record compares, taken before `transformParams` runs. */
const snapshotTracked = (
  params: LanguageModelV3CallOptions,
): Pick<
  LanguageModelV3CallOptions,
  "tools" | "toolChoice" | MiddlewareReplaySamplingField
> & { prompt: LanguageModelV3CallOptions["prompt"] | undefined } => {
  const tracked: ReturnType<typeof snapshotTracked> = {
    prompt: trackedPrompt(params),
    tools: params.tools?.map(snapshot),
    toolChoice: snapshot(params.toolChoice),
    stopSequences: snapshot(params.stopSequences),
  };
  for (const field of SAMPLING_NUMBER_FIELDS) {
    tracked[field] = params[field];
  }
  return tracked;
};

const changeOf = <T>(
  before: T | undefined,
  after: T | undefined,
): MiddlewareReplayChange<T> | undefined => {
  if (plainEqual(before, after)) {
    return undefined;
  }
  return after === undefined
    ? { kind: "cleared" }
    : { kind: "set", value: snapshot(after) };
};

const byName = (
  tools: readonly MiddlewareReplayTool[] | undefined,
): Map<string, MiddlewareReplayTool> | undefined => {
  const map = new Map<string, MiddlewareReplayTool>();
  for (const tool of tools ?? []) {
    if (map.has(tool.name)) {
      return undefined;
    }
    map.set(tool.name, tool);
  }
  return map;
};

/** Whether the prompt changed. One that could not be compared counts as changed. */
const promptDiffers = (
  before: LanguageModelV3CallOptions["prompt"] | undefined,
  after: LanguageModelV3CallOptions,
): boolean => {
  if (before === undefined) {
    return true;
  }
  try {
    return !plainEqual(before, after.prompt);
  } catch {
    return true;
  }
};

/**
 * What `after` changed relative to `before`, or undefined when tools cannot be
 * told apart by name (a duplicate name on either side).
 */
const buildReplayRecord = (
  layerId: string,
  before: ReturnType<typeof snapshotTracked>,
  after: LanguageModelV3CallOptions,
): MiddlewareReplayRecord | undefined => {
  const previous = byName(before.tools);
  const next = byName(after.tools);
  if (!previous || !next) {
    logger.warn(
      `Middleware '${layerId}' returned tools with duplicate names; its edits are not recorded for replay`,
    );
    return undefined;
  }
  const added: MiddlewareReplayTool[] = [];
  const replaced: MiddlewareReplayTool[] = [];
  for (const [name, tool] of next) {
    const old = previous.get(name);
    if (!old) {
      added.push(snapshot(tool));
    } else if (!plainEqual(old, tool)) {
      replaced.push(snapshot(tool));
    }
  }
  const removed = [...previous.keys()].filter((name) => !next.has(name));

  const sampling: {
    -readonly [K in keyof MiddlewareReplayRecord["sampling"]]: MiddlewareReplayRecord["sampling"][K];
  } = {};
  for (const field of SAMPLING_NUMBER_FIELDS) {
    const change = changeOf(before[field], after[field]);
    if (change) {
      sampling[field] = change;
    }
  }
  const stops = changeOf(before.stopSequences, after.stopSequences);
  if (stops) {
    sampling.stopSequences = stops;
  }

  const toolChoice = changeOf(before.toolChoice, after.toolChoice);
  return {
    layerId,
    tools: {
      added,
      removed,
      replaced,
      // Returned no tool list at all where its input had one: a replay hands
      // inner layers no list either, not an empty one.
      ...(after.tools === undefined && before.tools !== undefined
        ? { cleared: true }
        : {}),
    },
    ...(toolChoice ? { toolChoice } : {}),
    ...(promptDiffers(before.prompt, after) ? { promptChanged: true } : {}),
    sampling,
  };
};

/**
 * Tie this layer's record, if any, to the error escaping the invocation that
 * started at `startedAt`, dropping entries an earlier call left on the same
 * error object. Entries attached since `startedAt` came from this
 * invocation's inner layers and are kept.
 */
const attachReplayRecord = (
  error: unknown,
  startedAt: number,
  record: MiddlewareReplayRecord | undefined,
): void => {
  if (typeof error !== "object" || error === null) {
    return;
  }
  const previous = replayRecords.get(error);
  if (!previous && !record) {
    return;
  }
  const entries = new Map(
    [...(previous ?? [])].filter(([, entry]) => entry.attachedAt > startedAt),
  );
  if (record) {
    entries.set(record.layerId, { record, attachedAt: ++replayClock });
  }
  if (entries.size > 0) {
    replayRecords.set(error, entries);
  } else {
    replayRecords.delete(error);
  }
};

/**
 * `record` applied to `params`, the layer's current input: later layers keep
 * the final say because they run after this, as they always do. Recorded tools
 * are matched by name; one removed or replaced that the input no longer has is
 * skipped, and one added that it already has replaces it. A field whose value
 * already matches is left as it is. Returns `params` itself when nothing
 * changes, and undefined when the input has duplicate tool names, so the layer
 * runs normally instead.
 */
const applyReplayRecord = (
  params: LanguageModelV3CallOptions,
  record: MiddlewareReplayRecord,
): LanguageModelV3CallOptions | undefined => {
  const { added, removed, replaced, cleared } = record.tools;
  const editsTools =
    added.length > 0 ||
    removed.length > 0 ||
    replaced.length > 0 ||
    cleared === true;
  // Checked first, for every record: on an input it cannot tell apart by name
  // the layer runs normally, as it would not have been recorded either.
  const current = byName(params.tools);
  if (!current) {
    logger.warn(
      `Middleware '${record.layerId}' received tools with duplicate names on the schema resend; it runs again instead of replaying its edits`,
    );
    return undefined;
  }
  // A layer that changed nothing is still not called again.
  if (
    !editsTools &&
    !record.toolChoice &&
    Object.keys(record.sampling).length === 0
  ) {
    return params;
  }
  const next: LanguageModelV3CallOptions = { ...params };
  let changed = false;
  if (editsTools) {
    const gone = new Set(removed);
    // An addition of a name the input already has is a replacement.
    const updates = new Map(
      [...replaced, ...added].map((tool) => [tool.name, tool]),
    );
    const tools = (params.tools ?? []).flatMap((tool) => {
      if (gone.has(tool.name)) {
        return [];
      }
      const update = updates.get(tool.name);
      // A copy: an inner layer that edits it in place must not change the
      // record a retry of this request replays again.
      return [update ? snapshot(update) : tool];
    });
    for (const tool of added) {
      if (!current.has(tool.name)) {
        tools.push(snapshot(tool));
      }
    }
    const result =
      tools.length === 0 && (params.tools === undefined || cleared === true)
        ? undefined
        : tools;
    if (!plainEqual(params.tools, result)) {
      next.tools = result;
      changed = true;
    }
  }
  if (record.toolChoice) {
    const value =
      record.toolChoice.kind === "set"
        ? snapshot(record.toolChoice.value)
        : undefined;
    if (!plainEqual(params.toolChoice, value)) {
      changed = true;
      if (value === undefined) {
        delete next.toolChoice;
      } else {
        next.toolChoice = value;
      }
    }
  }
  for (const field of SAMPLING_NUMBER_FIELDS) {
    const change = record.sampling[field];
    const value = change?.kind === "set" ? change.value : undefined;
    if (change && params[field] !== value) {
      changed = true;
      if (value === undefined) {
        delete next[field];
      } else {
        next[field] = value;
      }
    }
  }
  const stops = record.sampling.stopSequences;
  if (stops) {
    const value = stops.kind === "set" ? [...stops.value] : undefined;
    if (!plainEqual(params.stopSequences, value)) {
      changed = true;
      if (value === undefined) {
        delete next.stopSequences;
      } else {
        next.stopSequences = value;
      }
    }
  }
  return changed ? next : params;
};

/**
 * buildReplayRecord, or no record when the values cannot be read (a revoked
 * Proxy, a throwing getter): the call goes on, and the layer runs again on a
 * resend instead of replaying.
 */
const recordOrUndefined = (
  ...args: Parameters<typeof buildReplayRecord>
): MiddlewareReplayRecord | undefined => {
  try {
    return buildReplayRecord(...args);
  } catch {
    logger.warn(
      `Middleware '${args[0]}' returned values that could not be compared; its edits are not recorded for replay`,
    );
    return undefined;
  }
};

/** applyReplayRecord, or undefined (run the layer normally) when it throws. */
const replayOrUndefined = (
  params: LanguageModelV3CallOptions,
  record: MiddlewareReplayRecord,
): LanguageModelV3CallOptions | undefined => {
  try {
    return applyReplayRecord(params, record);
  } catch {
    logger.warn(
      `Middleware '${record.layerId}' received values on the schema resend that could not be compared; it runs again instead of replaying its edits`,
    );
    return undefined;
  }
};

/** Base models whose chain holds a layer that opted in to replay. */
const replayBases = new WeakSet<LanguageModelV3>();

/** Whether the chain wrapped around `base` has an opted-in layer. */
export const wrapsReplayLayer = (base: LanguageModelV3): boolean =>
  replayBases.has(base);

/**
 * `offered` with only the tool and toolChoice changes the records hold, in
 * chain order: what the opted-in layers changed, without anything another
 * layer did to the call.
 */
export const applyReplayToolEdits = (
  offered: Pick<LanguageModelV3CallOptions, "tools" | "toolChoice">,
  records: ReadonlyMap<string, MiddlewareReplayRecord> | undefined,
): Pick<LanguageModelV3CallOptions, "tools" | "toolChoice"> => {
  let params: LanguageModelV3CallOptions = { ...offered, prompt: [] };
  for (const record of records?.values() ?? []) {
    params = replayOrUndefined(params, { ...record, sampling: {} }) ?? params;
  }
  return { tools: params.tools, toolChoice: params.toolChoice };
};

/**
 * Which of tools and toolChoice differ between what a chain handed down and
 * what is sent. Tool order is not compared, as it is not recorded; a value
 * that cannot be compared counts as different.
 */
export const unsentToolEdits = (
  handedDown: Pick<LanguageModelV3CallOptions, "tools" | "toolChoice">,
  sent: Pick<LanguageModelV3CallOptions, "tools" | "toolChoice">,
): Array<"tools" | "toolChoice"> => {
  const sorted = (tools: LanguageModelV3CallOptions["tools"]) =>
    [...(tools ?? [])].sort((a, b) => a.name.localeCompare(b.name));
  const differs = (read: () => boolean): boolean => {
    try {
      return read();
    } catch {
      return true;
    }
  };
  return [
    ...(differs(() => !plainEqual(sorted(handedDown.tools), sorted(sent.tools)))
      ? ["tools" as const]
      : []),
    ...(differs(() => !plainEqual(handedDown.toolChoice, sent.toolChoice))
      ? ["toolChoice" as const]
      : []),
  ];
};

/**
 * Stream calls of a chain whose layer has neither called down nor answered
 * yet: they may still start a provider stream.
 */
const startingStreams = new WeakMap<
  LanguageModelV3,
  { calls: Set<object>; waiting: Array<() => void> }
>();

/** The stream calls of the chain around `base` that are starting now. */
export const startingStreamCalls = (
  base: LanguageModelV3,
): ReadonlySet<object> => new Set(startingStreams.get(base)?.calls);

/**
 * When a stream call of the chain around `base`, other than the `earlier`
 * ones, is still starting, registers `then` to run once one of them is not,
 * and returns true.
 */
export const awaitStartingStreams = (
  base: LanguageModelV3,
  earlier: ReadonlySet<object>,
  then: () => void,
): boolean => {
  const starting = startingStreams.get(base);
  if (!starting || [...starting.calls].every((call) => earlier.has(call))) {
    return false;
  }
  starting.waiting.push(then);
  return true;
};

/** Counts one starting stream call until the returned function first runs. */
const markStarting = (base: LanguageModelV3): (() => void) => {
  const starting = startingStreams.get(base) ?? {
    calls: new Set<object>(),
    waiting: [],
  };
  startingStreams.set(base, starting);
  const call = {};
  starting.calls.add(call);
  return () => {
    if (starting.calls.delete(call)) {
      starting.waiting.splice(0).forEach((then) => then());
    }
  };
};

/**
 * Which layer invocation's code is running: an empty token and nothing else. A
 * connection or a timer keeps the async context it was made in, so anything
 * held here would outlive the turn.
 */
const callingLayer = new ScopedStorage<object>();

/** By the model called down to: the invocations that have not reached it yet. */
const notCalledDown = new WeakMap<LanguageModelV3, Set<() => void>>();

/**
 * By the model called down to, then by token: what that invocation runs once a
 * call of its reaches the model. Both go with the turn's models.
 */
const invocations = new WeakMap<LanguageModelV3, WeakMap<object, () => void>>();

/**
 * For the `doStream` of a model a layer calls down to, the base model included:
 * the calling layer is no longer starting. Seen where the call arrives, so it
 * does not matter whether the layer used its hook or its `model`. A call made
 * outside its invocation (a queue's worker) counts for the longest waiting one.
 */
export const noteStreamCall = (model: LanguageModelV3): void => {
  const token = callingLayer.getStore();
  const own = token && invocations.get(model)?.get(token);
  if (own) {
    own();
  } else {
    notCalledDown.get(model)?.values().next().value?.();
  }
};

const doWrap = (
  model: LanguageModelV3,
  middleware: LanguageModelV3Middleware,
  base: LanguageModelV3,
): LanguageModelV3 => {
  const layerId = replayLayerId(middleware);

  /**
   * Runs `transformParams` and, for an opted-in layer, builds the record of
   * what it changed. The record lives in the caller's invocation, never on the
   * layer, so two calls through one layer cannot see each other's. Inside a
   * replay scope for this chain, an opted-in layer with a record applies it
   * instead, and that record goes with any error the request raises.
   */
  const transform = async (
    params: LanguageModelV3CallOptions,
    type: "generate" | "stream",
  ): Promise<{
    transformed: LanguageModelV3CallOptions;
    record: MiddlewareReplayRecord | undefined;
  }> => {
    const recorded =
      layerId === undefined ? undefined : replayScope.get(base)?.get(layerId);
    const replayed = recorded && replayOrUndefined(params, recorded);
    if (recorded && replayed) {
      return { transformed: replayed, record: recorded };
    }
    // Copied first: a transform may edit `params` in place and return it.
    const before = layerId === undefined ? undefined : snapshotTracked(params);
    const untracked =
      layerId === undefined ? undefined : snapshotUnreplayed(params);
    const transformed = middleware.transformParams
      ? await middleware.transformParams({ type, params, model })
      : params;
    if (layerId !== undefined && untracked !== undefined) {
      warnUnreplayedEdits(layerId, untracked, transformed);
    }
    return {
      transformed,
      record:
        layerId === undefined || before === undefined
          ? undefined
          : recordOrUndefined(layerId, before, transformed),
    };
  };

  /**
   * Run `call`; if it rejects, tie this invocation's record to the error and
   * drop what an earlier invocation left on it.
   */
  const withRecord = async <T>(
    startedAt: number,
    record: MiddlewareReplayRecord | undefined,
    call: () => Promise<T>,
  ): Promise<T> => {
    try {
      if (layerId === undefined) {
        return await call();
      }
      // Inner layers and the request this invocation sends see this layer's
      // record beside the outer ones of the same chain.
      const records = new Map(recordScope.get(base));
      if (record) {
        records.set(layerId, record);
      } else {
        records.delete(layerId);
      }
      return await recordScope.run(base, records, call);
    } catch (error) {
      attachReplayRecord(error, startedAt, record);
      throw error;
    }
  };

  const self: LanguageModelV3 = {
    specificationVersion: "v3",
    provider: middleware.overrideProvider?.({ model }) ?? model.provider,
    modelId: middleware.overrideModelId?.({ model }) ?? model.modelId,
    supportedUrls:
      middleware.overrideSupportedUrls?.({ model }) ?? model.supportedUrls,
    async doGenerate(
      params: LanguageModelV3CallOptions,
    ): Promise<LanguageModelV3GenerateResult> {
      const startedAt = ++replayClock;
      const { transformed, record } = await transform(params, "generate");
      const doGenerate = () => model.doGenerate(transformed);
      const doStream = () => model.doStream(transformed);
      return await withRecord(startedAt, record, async () =>
        middleware.wrapGenerate
          ? await middleware.wrapGenerate({
              doGenerate,
              doStream,
              params: transformed,
              model,
            })
          : await doGenerate(),
      );
    },
    async doStream(
      params: LanguageModelV3CallOptions,
    ): Promise<LanguageModelV3StreamResult> {
      const startedAt = ++replayClock;
      const started = markStarting(base);
      // After counting itself: the layer above stops counting from here.
      noteStreamCall(self);
      const waiting = notCalledDown.get(model) ?? new Set<() => void>();
      notCalledDown.set(model, waiting);
      const calledDown = () => {
        waiting.delete(calledDown);
        started();
      };
      try {
        const { transformed, record } = await transform(params, "stream");
        const token = {};
        const below =
          invocations.get(model) ?? new WeakMap<object, () => void>();
        invocations.set(model, below.set(token, calledDown));
        const doGenerate = () => model.doGenerate(transformed);
        const doStream = () =>
          callingLayer.run(token, () => model.doStream(transformed));
        return await withRecord(startedAt, record, async () => {
          if (!middleware.wrapStream) {
            return await doStream();
          }
          const { wrapStream } = middleware;
          waiting.add(calledDown);
          return await callingLayer.run(token, () =>
            wrapStream.call(middleware, {
              doGenerate,
              doStream,
              params: transformed,
              model,
            }),
          );
        });
      } finally {
        calledDown();
      }
    },
  };
  return self;
};

export const wrapLanguageModel = ({
  model,
  middleware,
}: {
  model: LanguageModelV3;
  middleware: LanguageModelV3Middleware | LanguageModelV3Middleware[];
}): LanguageModelV3 => {
  const layers = Array.isArray(middleware) ? [...middleware] : [middleware];
  if (layers.some((m) => replayLayerId(m) !== undefined)) {
    replayBases.add(model);
  }
  return layers
    .reverse()
    .reduce<LanguageModelV3>((wrapped, m) => doWrap(wrapped, m, model), model);
};
