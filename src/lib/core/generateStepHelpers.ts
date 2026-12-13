/**
 * Per-step helpers shared by the native generate and stream loops: tool-choice
 * resolution, tool-input parsing and validation, tool declarations and the
 * JSON Schema instruction fallback. They were moved out of
 * the native generate loop's file unchanged, before that loop was retired.
 */

import { logger } from "../utils/logger.js";
import { convertZodToJsonSchema } from "../utils/schemaConversion.js";
import type {
  FinishReason,
  StepResult,
  StepToolChoiceInput,
  Tool,
  ToolDateIssue,
} from "../types/index.js";

const DEFAULT_TOOL_CHOICE_STEPS = 1;

/**
 * A choice that compels a tool call: `"required"` or a named tool, in either
 * the NeuroLink string/object shape or the v3 `{ type }` object shape.
 * `"auto"` and `"none"` leave the model free (or forbidden) and are never
 * time-limited.
 */
const isForcedToolChoice = (choice: unknown): boolean => {
  if (choice === "required") {
    return true;
  }
  if (typeof choice === "object" && choice !== null) {
    const type = (choice as { type?: unknown }).type;
    return type === "required" || type === "tool" || type === "any";
  }
  return false;
};

/**
 * The tool a choice forces by name, when it forces one. Both wire mappers
 * honour exactly `{ type: "tool", toolName }` with a non-empty name, so
 * that is the only shape that names a function on the wire.
 */
const forcedToolName = (choice: unknown): string | undefined => {
  if (typeof choice !== "object" || choice === null) {
    return undefined;
  }
  const { type, toolName } = choice as { type?: unknown; toolName?: unknown };
  return type === "tool" && typeof toolName === "string" && toolName !== ""
    ? toolName
    : undefined;
};

/**
 * The name a choice forces when `declaredTools` is known and lacks it, else
 * undefined. Own keys only: the live record may have a null prototype or be
 * keyed by a name such as "constructor".
 */
const undeclaredForcedToolName = (
  choice: unknown,
  declaredTools: StepToolChoiceInput["declaredTools"],
): string | undefined => {
  if (!declaredTools) {
    return undefined;
  }
  const name = forcedToolName(choice);
  return name !== undefined && !Object.hasOwn(declaredTools, name)
    ? name
    : undefined;
};

/**
 * A forced choice for a tool the request does not declare is dropped for the
 * step rather than sent, so a stale hook or a platform-gated tool degrades
 * the turn to the model's own choice instead of failing it with a 400.
 */
const warnUndeclaredForcedTool = (
  toolName: string,
  step: number,
  source: "prepareStep" | "base",
): void => {
  logger.warn(
    source === "prepareStep"
      ? `prepareStep forced tool "${toolName}" at step ${step}, but the request does not declare it; ignoring the override for this step`
      : `toolChoice forces tool "${toolName}" at step ${step}, but the request does not declare it; using "auto" for this step`,
    { toolName, step, source },
  );
};

/**
 * `toolChoiceSteps` is a count of leading steps, so anything but a
 * non-negative integer is meaningless. Fall back to the default with a WARN
 * rather than throw: a bad knob should not fail a turn that would otherwise
 * complete, but it must not be silent either.
 */
const normalizeToolChoiceSteps = (value: number | undefined): number => {
  if (value === undefined) {
    return DEFAULT_TOOL_CHOICE_STEPS;
  }
  if (Number.isInteger(value) && value >= 0) {
    return value;
  }
  logger.warn(
    `toolChoiceSteps must be a non-negative integer; got ${String(value)} — using ${DEFAULT_TOOL_CHOICE_STEPS}`,
  );
  return DEFAULT_TOOL_CHOICE_STEPS;
};

/**
 * Fields of a `prepareStep` result that the former AI-SDK loop honoured and
 * the native loops do not. Their presence is reported once per process: a
 * hook written for the old loop that hides a destructive tool through
 * `experimental_activeTools` would otherwise fail open in silence.
 */
const IGNORED_PREPARE_STEP_FIELDS = [
  "model",
  "activeTools",
  "experimental_activeTools",
] as const;
let warnedIgnoredPrepareStepFields = false;

const warnIgnoredPrepareStepFields = (prepared: unknown): void => {
  if (
    warnedIgnoredPrepareStepFields ||
    !prepared ||
    typeof prepared !== "object"
  ) {
    return;
  }
  const present = IGNORED_PREPARE_STEP_FIELDS.filter(
    (field) => (prepared as Record<string, unknown>)[field] !== undefined,
  );
  if (present.length === 0) {
    return;
  }
  warnedIgnoredPrepareStepFields = true;
  logger.warn(
    `prepareStep returned ${present.join(", ")}, which the native loops ignore — only toolChoice is honoured. Use toolFilter / excludeTools for tool visibility and set the model on the request. (reported once)`,
  );
};

/**
 * Await the caller's hook without letting it outlive the turn: a hook that
 * stalls (a remote policy service that never answers) parked the loop past
 * every deadline, because nothing observed the abort signal while the hook
 * was pending. An abort rejects with the signal's reason so the loop's
 * cancellation path handles it like any other abort.
 */
const awaitPrepareStep = <T>(
  pending: PromiseLike<T>,
  abortSignal: AbortSignal | undefined,
): Promise<T> => {
  if (!abortSignal) {
    return Promise.resolve(pending);
  }
  if (abortSignal.aborted) {
    // The hook has already been invoked. Its promise is abandoned here, so
    // a rejection it settles with later must have a handler: without one it
    // is an unhandled rejection, which terminates Node by default.
    void Promise.resolve(pending).catch(() => undefined);
    return Promise.reject(abortReason(abortSignal));
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => reject(abortReason(abortSignal));
    abortSignal.addEventListener("abort", onAbort, { once: true });
    // Both handlers stay attached after an abort wins the race, so a hook
    // that rejects afterwards is observed (the second `reject` is a no-op).
    Promise.resolve(pending).then(
      (value) => {
        abortSignal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error: unknown) => {
        abortSignal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
};

const abortReason = (signal: AbortSignal): unknown => {
  if (signal.reason instanceof Error) {
    return signal.reason;
  }
  const error = new Error(
    typeof signal.reason === "string" ? signal.reason : "Request was aborted.",
  );
  error.name = "AbortError";
  return error;
};

/**
 * Decide the tool choice for ONE step of a multi-step loop.
 *
 * A forced choice held on every step compels a tool call on every step, so
 * the loop could only end when `maxSteps` ran out — which is exactly what
 * happened before this existed. The rule: a forced choice applies while
 * `step < toolChoiceSteps` (default 1), after which the model chooses
 * (`"auto"`). `"auto"` and `"none"` pass through unchanged on every step.
 *
 * A `prepareStep` hook, when supplied, runs first and its `toolChoice` wins
 * for the step — including a forced choice past `toolChoiceSteps`, which is
 * how a caller forces a tool on step 3 only. A hook that returns no
 * `toolChoice` defers to the rule. Nothing else on the hook's result is read.
 *
 * A forced single-tool choice, from the hook or from the turn, that names a
 * tool outside `declaredTools` is warned about and not sent. A hook's choice
 * is then treated as "no override" and the rule decides; the turn's own
 * choice becomes `"auto"`. Without `declaredTools` nothing is checked.
 *
 * A hook that THROWS is logged and treated as "no override": the steps
 * already billed are kept and the rule decides. An abort of the turn while
 * the hook is pending is not a hook failure and is re-thrown. The two are
 * told apart by the LOOP's signal, never by the error's name: a hook that
 * rejects with its own `AbortError` (its policy service timed out) has
 * failed, and must not end a turn the caller never cancelled.
 */
export async function resolveStepToolChoice(
  input: StepToolChoiceInput,
): Promise<unknown> {
  if (input.prepareStep) {
    let prepared: Awaited<
      ReturnType<NonNullable<StepToolChoiceInput["prepareStep"]>>
    >;
    try {
      prepared = await awaitPrepareStep(
        input.prepareStep({
          steps: input.steps,
          stepNumber: input.step,
          maxSteps: input.maxSteps,
          model: input.model,
        }),
        input.abortSignal,
      );
    } catch (hookError) {
      if (input.abortSignal?.aborted) {
        throw abortReason(input.abortSignal);
      }
      logger.warn(
        `prepareStep threw at step ${input.step}; using the default tool choice for this step`,
        {
          error:
            hookError instanceof Error ? hookError.message : String(hookError),
        },
      );
      prepared = undefined;
    }
    warnIgnoredPrepareStepFields(prepared);
    if (prepared?.toolChoice !== undefined) {
      const undeclaredPrepared = undeclaredForcedToolName(
        prepared.toolChoice,
        input.declaredTools,
      );
      if (undeclaredPrepared === undefined) {
        return prepared.toolChoice;
      }
      warnUndeclaredForcedTool(undeclaredPrepared, input.step, "prepareStep");
    }
  }
  if (input.base === undefined) {
    return undefined;
  }
  if (!isForcedToolChoice(input.base)) {
    return input.base;
  }
  if (input.step >= normalizeToolChoiceSteps(input.toolChoiceSteps)) {
    return "auto";
  }
  const undeclaredBase = undeclaredForcedToolName(
    input.base,
    input.declaredTools,
  );
  if (undeclaredBase === undefined) {
    return input.base;
  }
  warnUndeclaredForcedTool(undeclaredBase, input.step, "base");
  return "auto";
}

/**
 * Translate a NeuroLink-shape tool choice (`"auto"` / `"none"` /
 * `"required"` / `{ type: "tool", toolName }`) into the v3 call-option
 * OBJECT every `doGenerate` converter switches on. The bare strings were
 * being handed straight to `doGenerate`; Anthropic's converter normalises
 * them, but the OpenAI-compatible one reads `.type` off the value and
 * silently dropped every string form. An already-object value passes
 * through untouched.
 */
export const toV3ToolChoice = (
  choice: unknown,
): Record<string, unknown> | undefined => {
  if (choice === undefined || choice === null) {
    return undefined;
  }
  if (typeof choice === "string") {
    return choice === "auto" || choice === "none" || choice === "required"
      ? { type: choice }
      : undefined;
  }
  if (typeof choice === "object") {
    return choice as Record<string, unknown>;
  }
  return undefined;
};

const KNOWN_FINISH_REASONS: ReadonlySet<string> = new Set([
  "stop",
  "length",
  "content-filter",
  "tool-calls",
  "error",
  "other",
]);

const toFinishReason = (value: string): FinishReason =>
  KNOWN_FINISH_REASONS.has(value) ? (value as FinishReason) : "other";

/**
 * The record of one completed step that `prepareStep` receives in `steps`.
 * Built the same way by every native loop so a hook sees one shape.
 */
export const toPrepareStepRecord = (step: {
  stepNumber: number;
  content: Array<Record<string, unknown>>;
  text: string;
  toolCalls: Array<{ toolName: string; toolCallId: string; input: unknown }>;
  toolResults: Array<{
    toolName: string;
    toolCallId: string;
    output: unknown;
  }>;
  finishReason: string;
  inputTokens: number;
  outputTokens: number;
  /** Prompt-cache tokens for the step, when the provider reports them. */
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
}): StepResult<Record<string, Tool>> => {
  const hasCacheDetail =
    step.cacheReadTokens !== undefined || step.cacheWriteTokens !== undefined;
  return {
    stepNumber: step.stepNumber,
    content: step.content as Array<{ type: string } & Record<string, unknown>>,
    text: step.text,
    toolCalls: step.toolCalls,
    toolResults: step.toolResults,
    finishReason: toFinishReason(step.finishReason),
    usage: {
      inputTokens: step.inputTokens,
      outputTokens: step.outputTokens,
      totalTokens: step.inputTokens + step.outputTokens,
      ...(hasCacheDetail
        ? {
            inputTokenDetails: {
              noCacheTokens: step.inputTokens,
              cacheReadTokens: step.cacheReadTokens ?? 0,
              cacheWriteTokens: step.cacheWriteTokens ?? 0,
            },
            cachedInputTokens: step.cacheReadTokens ?? 0,
          }
        : {}),
    },
  };
};

/**
 * Narrow a model handle to the delegating shape this loop drives.
 * `LanguageModel` is a union that includes a bare string id, and a double
 * assertion through unknown is banned by Critical Rule 14.
 */
export const hasNativeDoGenerate = (
  value: unknown,
): value is {
  doGenerate: (
    options: Record<string, unknown>,
  ) => Promise<Record<string, unknown>>;
} =>
  typeof value === "object" &&
  value !== null &&
  typeof (value as { doGenerate?: unknown }).doGenerate === "function";

/**
 * Parse a tool call's arguments, distinguishing "no arguments" from "the model
 * emitted something that is not JSON". Silently substituting `{}` for the
 * second case ran the tool with empty input and reported success, so a
 * malformed call looked identical to a legitimate no-arg one.
 */
export const parseToolInput = (
  raw: unknown,
): { input: unknown; error?: string } => {
  if (typeof raw !== "string") {
    return { input: raw ?? {} };
  }
  if (raw.trim() === "") {
    return { input: {} };
  }
  try {
    return { input: JSON.parse(raw) };
  } catch {
    return { input: {}, error: "arguments were not valid JSON" };
  }
};

/** A tool's inputSchema with its lazy (function) form, if any, resolved. */
export const resolveToolInputSchema = (
  schema: Tool["inputSchema"],
): Exclude<Tool["inputSchema"], (...args: never[]) => unknown> =>
  typeof schema === "function" ? resolveToolInputSchema(schema()) : schema;

/**
 * The provider-neutral declaration of one tool: the shape every provider's
 * `doGenerate` already converts to its own wire format. The loop uses it for
 * the tools discovery loads mid-turn, and the providers that run the loop use
 * it for their initial declarations, so a tool is declared the same way
 * whether it is there at the start or joins later.
 */
export const toNativeToolDeclaration = (name: string, tool: Tool) => ({
  type: "function" as const,
  name,
  description: tool.description ?? "",
  inputSchema: declaredInputSchema(name, tool),
});

// A lazy schema that throws must not take the whole request down: SageMaker and
// Anthropic declared any function-valued schema as the empty object schema
// before the lazy form was resolved here, so a broken one falls back to that.
// A tool written as `tool({ parameters })` carries its schema in `parameters`
// rather than `inputSchema`; the stream path (nativeToolFormat.ts) already reads
// both, so generate() must too or it declares the tool with no arguments.
function declaredInputSchema(name: string, tool: Tool): object {
  const empty = { type: "object", properties: {} };
  const schema =
    tool.inputSchema ??
    (tool as { parameters?: Tool["inputSchema"] }).parameters;
  if (!schema) {
    return empty;
  }
  try {
    return convertZodToJsonSchema(resolveToolInputSchema(schema));
  } catch (error) {
    logger.warn(
      `[generateStepHelpers] input schema of tool "${name}" could not be resolved; declaring it with an empty object schema`,
      { error: error instanceof Error ? error.message : String(error) },
    );
    return empty;
  }
}

/**
 * A copy of `input` where each value Zod rejected as "expected date" and that
 * is an ISO-8601 date or date-time string has become a `Date`; undefined when
 * there is nothing to convert. The input itself is never mutated.
 */
const ISO_DATE_STRING =
  /^(\d{4})-(\d{2})-(\d{2})(?:[Tt ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:[Zz]|[+-]\d{2}:?\d{2})?)?$/;

/** The Date for an ISO-8601 date or date-time string; undefined for anything else, including 2026-02-31. */
const parseIsoDate = (value: unknown): Date | undefined => {
  if (typeof value !== "string") {
    return undefined;
  }
  const match = ISO_DATE_STRING.exec(value);
  if (match === null) {
    return undefined;
  }
  // Date.parse rolls an impossible day over (2026-02-31 becomes March 3), which
  // would hand the tool a date the model never named. Check the calendar day.
  const [, year, month, day] = match;
  // setUTCFullYear, not Date.UTC: Date.UTC reads years 0-99 as 1900-1999.
  const probe = new Date(0);
  probe.setUTCFullYear(Number(year), Number(month) - 1, Number(day));
  if (
    probe.getUTCFullYear() !== Number(year) ||
    probe.getUTCMonth() !== Number(month) - 1 ||
    probe.getUTCDate() !== Number(day)
  ) {
    return undefined;
  }
  const time = Date.parse(value);
  return Number.isNaN(time) ? undefined : new Date(time);
};

/**
 * The ways to read a failed validation as "these strings were meant as dates".
 * Each candidate is a set of positions to convert together. Positions outside
 * any union are in every candidate; a union contributes one alternative per
 * branch, so a branch that wants a date in one field is tried without the dates
 * the other branches wanted elsewhere.
 *
 * A union failure is one issue with each branch's issues nested. Zod 4 puts
 * them in `errors` with paths relative to the union's; Zod 3 puts them in
 * `unionErrors[].issues` with absolute paths.
 */
const valueAt = (input: unknown, path: PropertyKey[]): unknown => {
  let cursor: unknown = input;
  for (const key of path) {
    cursor = (cursor as Record<PropertyKey, unknown> | null | undefined)?.[key];
  }
  return cursor;
};

const dateCandidates = (
  issues: unknown,
  base: PropertyKey[],
  input: unknown,
): PropertyKey[][][] => {
  let candidates: PropertyKey[][][] = [[]];
  if (!Array.isArray(issues)) {
    return candidates;
  }
  for (const issue of issues as ToolDateIssue[]) {
    if (!Array.isArray(issue.path)) {
      continue;
    }
    const path = [...base, ...(issue.path as PropertyKey[])];
    let alternatives: PropertyKey[][][] | undefined;
    if (issue.code === "invalid_type" && issue.expected === "date") {
      // A position that holds nothing convertible is left to fail as it did.
      const value = valueAt(input, path);
      if (Array.isArray(value)) {
        // A set reached through a preprocess is reported at the field with the
        // array as its value: convert its date strings member by member. The
        // reading that converts every one is tried first; then, for up to
        // eight members, one that leaves a member as the string it was, since
        // the schema may accept a literal that merely looks like a date.
        const members = value
          .map((v, i) => (parseIsoDate(v) !== undefined ? i : -1))
          .filter((i) => i >= 0);
        if (members.length > 0) {
          // The reading that converts every member comes first. Then, over the
          // first six members, every smaller subset (largest first), so any
          // number of date-shaped literals can be left as the strings they
          // were: the schema may accept a literal that merely looks like a date.
          const head = members.slice(0, 6);
          const subsets: number[][] = [];
          for (let mask = (1 << head.length) - 2; mask > 0; mask--) {
            subsets.push(head.filter((_, bit) => (mask >> bit) & 1));
          }
          subsets.sort((x, y) => y.length - x.length);
          alternatives = [
            members.map((i) => [...path, i]),
            ...subsets.map((subset) =>
              [...subset, ...members.slice(6)].map((i) => [...path, i]),
            ),
          ];
        }
      } else if (parseIsoDate(value) !== undefined) {
        alternatives = [[path]];
      }
    } else if (issue.code === "invalid_union") {
      const branches: unknown[] = [];
      if (Array.isArray(issue.errors)) {
        for (const branch of issue.errors as unknown[]) {
          branches.push(dateCandidates(branch, path, input));
        }
      }
      if (Array.isArray(issue.unionErrors)) {
        for (const e of issue.unionErrors as Array<{ issues?: unknown }>) {
          branches.push(dateCandidates(e?.issues, [], input));
        }
      }
      // Alternatives are the branches' own candidates, those that convert
      // something; a union with none contributes nothing.
      const useful = (branches as PropertyKey[][][][])
        .flat()
        .filter((candidate) => candidate.length > 0);
      if (useful.length > 0) {
        alternatives = useful;
      }
    }
    if (alternatives !== undefined) {
      const next: PropertyKey[][][] = [];
      for (const have of candidates) {
        for (const add of alternatives) {
          next.push([...have, ...add]);
        }
      }
      // Bounded: a schema with many unions must not multiply without limit.
      // Only alternatives that can apply to this input got here, so the cap
      // never drops the one conversion that would have worked.
      candidates = next.slice(0, 512);
    }
  }
  return candidates;
};

/**
 * A copy of `input` with the string at each position converted, or undefined
 * if any position holds something that is not a date string. Only the
 * containers on the way to a converted value are copied: everything else is
 * shared with `input`, so a class instance elsewhere in it keeps its prototype
 * and nothing uncloneable is ever cloned.
 */
const applyDateConversions = (
  input: unknown,
  positions: PropertyKey[][],
): unknown => {
  const rewrite = (node: unknown, rest: PropertyKey[][]): unknown => {
    // Positions that end here are converted; the others descend by their key.
    const here = rest.find((path) => path.length === 0);
    if (here !== undefined) {
      return parseIsoDate(node);
    }
    if (node === null || typeof node !== "object") {
      return undefined;
    }
    const byKey = new Map<PropertyKey, PropertyKey[][]>();
    for (const path of rest) {
      const [key, ...tail] = path;
      byKey.set(key, [...(byKey.get(key) ?? []), tail]);
    }
    const replacements = new Map<PropertyKey, unknown>();
    for (const [key, tails] of byKey) {
      const replaced = rewrite(
        (node as Record<PropertyKey, unknown>)[key],
        tails,
      );
      if (replaced === undefined) {
        return undefined;
      }
      replacements.set(key, replaced);
    }
    if (Array.isArray(node)) {
      const copy = Array.prototype.slice.call(node) as unknown[];
      for (const [key, value] of replacements) {
        copy[key as number] = value;
      }
      return copy;
    }
    // Own property descriptors, not Object.assign: assigning would run every
    // getter on the object, including ones outside the schema that throw. The
    // converted properties are written into the descriptors before anything is
    // defined, so a frozen or non-writable original is never redefined.
    const descriptors = Object.getOwnPropertyDescriptors(node);
    for (const [key, value] of replacements) {
      descriptors[key as string] = {
        value,
        writable: true,
        enumerable: true,
        configurable: true,
      };
    }
    const proto = Object.getPrototypeOf(node);
    if (proto !== Object.prototype && proto !== null) {
      // A class instance may keep state in private fields, which a copy made
      // with Object.create would not have. A proxy keeps the original as the
      // receiver for everything except the converted properties.
      return new Proxy(node as object, {
        get: (target, key) => {
          if (replacements.has(key)) {
            return replacements.get(key);
          }
          const value = Reflect.get(target, key, target);
          return typeof value === "function" ? value.bind(target) : value;
        },
        has: (target, key) => replacements.has(key) || Reflect.has(target, key),
      });
    }
    return Object.defineProperties(
      Object.create(Object.getPrototypeOf(node)),
      descriptors,
    );
  };
  return positions.length === 0 ? undefined : rewrite(input, positions);
};

/**
 * The inputs worth validating again after a failure: for each way of reading
 * the issues as dates, the input with those strings converted. Empty when no
 * reading applies.
 */
const reviveDateStrings = (input: unknown, error: unknown): unknown[] => {
  const issues = (error as { issues?: unknown } | null)?.issues;
  const out: unknown[] = [];
  for (const positions of dateCandidates(issues, [], input)) {
    const revived = applyDateConversions(input, positions);
    if (revived !== undefined) {
      out.push(revived);
    }
  }
  return out;
};

/**
 * Validate parsed input against the tool's own schema when it exposes one.
 *
 * `generateText` validated tool input before dispatch; the native loop did
 * not, so a call whose shape the tool rejects reached `execute` and failed
 * inside user code — or worse, did not fail. A Zod schema is detected by
 * `safeParse`; anything else is passed through, since a JSON Schema needs a
 * validator this loop has no business carrying. A throwing resolver or
 * refinement rejects only that call, without forwarding private exception text.
 */
export const validateToolInput = async (
  tool: Tool | undefined,
  input: unknown,
): Promise<ReturnType<typeof parseToolInput>> => {
  try {
    const schema = tool?.inputSchema
      ? resolveToolInputSchema(tool.inputSchema)
      : undefined;
    if (
      !schema ||
      typeof schema !== "object" ||
      !("safeParse" in schema) ||
      typeof schema.safeParse !== "function"
    ) {
      return { input };
    }
    const parse = async (value: unknown) =>
      "safeParseAsync" in schema && typeof schema.safeParseAsync === "function"
        ? await schema.safeParseAsync(value)
        : schema.safeParse(value);
    let result = await parse(input);
    if (!result.success) {
      // The wire schema describes z.date() as a date-time string (JSON has no
      // Date), so a model sends a string and a plain z.date() rejects it. Turn
      // exactly the strings Zod named as "expected date" into Dates and
      // validate again; every other mismatch is left to fail as before.
      // Each reading of the failure is tried; the first that validates wins.
      // When none does, the last retry's error is reported, so a date that
      // parses but breaks `.min()` says so rather than repeating "expected
      // date" and inviting the same value again.
      for (const revived of reviveDateStrings(input, result.error)) {
        try {
          const retry = await parse(revived);
          result = retry;
          if (retry.success) {
            break;
          }
        } catch {
          // A branch that cannot take this reading (a refinement that throws
          // on a Date) must not stop the readings that follow it.
          continue;
        }
      }
    }
    if (result.success) {
      return { input: result.data };
    }
    const detail =
      result.error instanceof Error ? result.error.message : "schema mismatch";
    return { input, error: `input did not match the tool's schema: ${detail}` };
  } catch {
    return { input, error: "input schema validation threw" };
  }
};

/**
 * Spell a JSON Schema into the conversation's system turn.
 *
 * The structured-output fallback for vendors that reject or ignore
 * `response_format`. Merged into an existing trailing system message rather
 * than appended as a second one: several self-hosted OpenAI-compatible stacks
 * honour only the first system message, so a second would be dropped and the
 * fallback would silently do nothing.
 */
export const appendJsonSchemaInstruction = (
  conversation: Array<Record<string, unknown>>,
  schema: unknown,
): Array<Record<string, unknown>> => {
  // "value", not "object": a ValidationSchema also accepts array and scalar
  // roots (z.array(...), z.string()), and demanding an object told a
  // compliant model to emit something those roots can never satisfy — so the
  // fallback silently produced nothing for them however well the model
  // complied. The generate path's own re-ask prompt was corrected for this
  // reason; this shared helper, used by both paths, was missed.
  const instruction =
    "When you give your final answer, respond with only a single JSON value " +
    "that conforms to the following JSON Schema. No prose before or after it, " +
    `and no markdown code fence. JSON Schema: ${JSON.stringify(schema)}`;
  const lastSystemIndex = conversation.reduce(
    (found, message, index) => (message.role === "system" ? index : found),
    -1,
  );
  if (lastSystemIndex === -1) {
    return [{ role: "system", content: instruction }, ...conversation];
  }
  const existing = conversation[lastSystemIndex];
  const content =
    typeof existing.content === "string"
      ? `${existing.content}\n\n${instruction}`
      : instruction;
  return conversation.map((message, index) =>
    index === lastSystemIndex ? { ...message, content } : message,
  );
};
