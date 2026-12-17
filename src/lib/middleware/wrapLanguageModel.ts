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

/**
 * Records for the call whose error escaped, by layer id, each with when it was
 * attached on the replay clock. Nothing reads these yet; a later step replays
 * them when a schema request is sent again.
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

const isPlainObject = (value: object): boolean => {
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
};

/**
 * Deep equality for the plain data in call options. Key order does not
 * matter; an absent key differs from one set to `undefined`; anything that is
 * neither an array nor a plain object equals only itself. Local rather than
 * node:util's `isDeepStrictEqual`, because the browser build swaps that for a
 * JSON.stringify comparison, which reads a key reorder as a change.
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
    return false;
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

/** Whether structuredClone copies the value faithfully: plain data only. */
const isPlainData = (value: unknown, path = new Set<object>()): boolean => {
  if (value === null || typeof value !== "object") {
    return typeof value !== "function" && typeof value !== "symbol";
  }
  if ((!Array.isArray(value) && !isPlainObject(value)) || path.has(value)) {
    return false;
  }
  path.add(value);
  const plain = Object.values(value).every((item) => isPlainData(item, path));
  path.delete(value);
  return plain;
};

/**
 * A detached copy of plain data, so a later in-place edit by this layer or an
 * inner one cannot change what was recorded. Anything else (a class instance,
 * a function inside) keeps its identity rather than being copied unfaithfully.
 */
const snapshot = <T>(value: T): T =>
  isPlainData(value) ? structuredClone(value) : value;

/** A copy of what a record compares, taken before `transformParams` runs. */
const snapshotTracked = (
  params: LanguageModelV3CallOptions,
): Pick<
  LanguageModelV3CallOptions,
  "tools" | "toolChoice" | MiddlewareReplaySamplingField
> => {
  const tracked: Pick<
    LanguageModelV3CallOptions,
    "tools" | "toolChoice" | MiddlewareReplaySamplingField
  > = {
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

/**
 * What `after` changed relative to `before`, or undefined when tools cannot be
 * told apart by name (a duplicate name on either side).
 */
const buildReplayRecord = (
  layerId: string,
  before: Pick<
    LanguageModelV3CallOptions,
    "tools" | "toolChoice" | MiddlewareReplaySamplingField
  >,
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
    tools: { added, removed, replaced },
    ...(toolChoice ? { toolChoice } : {}),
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

const doWrap = (
  model: LanguageModelV3,
  middleware: LanguageModelV3Middleware,
): LanguageModelV3 => {
  const layerId = replayLayerId(middleware);

  /**
   * Runs `transformParams` and, for an opted-in layer, builds the record of
   * what it changed. The record lives in the caller's invocation, never on the
   * layer, so two calls through one layer cannot see each other's.
   */
  const transform = async (
    params: LanguageModelV3CallOptions,
    type: "generate" | "stream",
  ): Promise<{
    transformed: LanguageModelV3CallOptions;
    record: MiddlewareReplayRecord | undefined;
  }> => {
    // Copied first: a transform may edit `params` in place and return it.
    const before = layerId === undefined ? undefined : snapshotTracked(params);
    const transformed = middleware.transformParams
      ? await middleware.transformParams({ type, params, model })
      : params;
    return {
      transformed,
      record:
        layerId === undefined || before === undefined
          ? undefined
          : buildReplayRecord(layerId, before, transformed),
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
      return await call();
    } catch (error) {
      attachReplayRecord(error, startedAt, record);
      throw error;
    }
  };

  return {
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
      const { transformed, record } = await transform(params, "stream");
      const doGenerate = () => model.doGenerate(transformed);
      const doStream = () => model.doStream(transformed);
      return await withRecord(startedAt, record, async () =>
        middleware.wrapStream
          ? await middleware.wrapStream({
              doGenerate,
              doStream,
              params: transformed,
              model,
            })
          : await doStream(),
      );
    },
  };
};

export const wrapLanguageModel = ({
  model,
  middleware,
}: {
  model: LanguageModelV3;
  middleware: LanguageModelV3Middleware | LanguageModelV3Middleware[];
}): LanguageModelV3 =>
  (Array.isArray(middleware) ? [...middleware] : [middleware])
    .reverse()
    .reduce<LanguageModelV3>((wrapped, m) => doWrap(wrapped, m), model);
