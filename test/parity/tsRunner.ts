/**
 * TypeScript SDK runner: `tsRunner.ts <case-file> <upstream-url>`.
 * Runs the case's `sdk.generate` or `sdk.stream` input against the built
 * package and prints what the caller saw as one `PARITY_RECORD <json>` line.
 */
import { readFileSync } from "node:fs";
import { jsonSchema, NeuroLink, tool } from "../../dist/index.js";

const [caseFile, upstream] = process.argv.slice(2);
if (!caseFile || !upstream) {
  throw new Error("usage: tsRunner.ts <case-file> <upstream-url>");
}
const parityCase = JSON.parse(readFileSync(caseFile, "utf8"));
const { tools, schema, ...rest } = parityCase.input;

type CaseTool = {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  /** Present when the runtime runs the tool itself. */
  execute?: { returns?: unknown; throws?: string };
};

/** What each executable tool was called with, in call order. */
const invocations: Array<{ name: string; input: unknown }> = [];

function buildTool(t: CaseTool) {
  const definition = {
    description: t.description,
    inputSchema: jsonSchema(t.parameters),
  };
  if (!t.execute) {
    return tool(definition);
  }
  const { returns, throws } = t.execute;
  return tool({
    ...definition,
    execute: async (input: unknown) => {
      invocations.push({ name: t.name, input });
      if (throws !== undefined) {
        throw new Error(throws);
      }
      return returns;
    },
  });
}

const options = {
  ...rest,
  provider: parityCase.provider.id,
  model: parityCase.provider.model,
  credentials: {
    [parityCase.provider.credentialsKey ?? parityCase.provider.id]: {
      apiKey: process.env.PARITY_API_KEY,
      baseURL: `${upstream}/v1`,
    },
  },
  ...(schema ? { schema: jsonSchema(schema) } : {}),
  ...(tools
    ? {
        tools: Object.fromEntries(
          (tools as CaseTool[]).map((t) => [t.name, buildTool(t)]),
        ),
        toolFilter: (tools as CaseTool[]).map((t) => t.name),
      }
    : {}),
};

/**
 * Result fields left out: `stream` (recorded as `events`), `toolEvents` (a
 * live iterator over the events in `toolEvents` below), `responseTime` and
 * `availableTools` (wall clock, and this process's tool registry).
 */
const OMITTED = new Set([
  "stream",
  "toolEvents",
  "responseTime",
  "availableTools",
]);
/** Wall-clock and random members of otherwise comparable fields. */
const UNSTABLE = new Set([
  "timestamp",
  "executionId",
  "responseTime",
  "duration",
  "durationMs",
  "startedAt",
  "startTime",
  "streamId",
]);

/**
 * Drops the unstable members of an event, execution or metadata object itself.
 * Nothing nested is touched, so tool arguments and output stay whole.
 */
function stable(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(stable);
  }
  if (!value || typeof value !== "object") {
    return value;
  }
  return Object.fromEntries(
    Object.entries(value).filter(([key]) => !UNSTABLE.has(key)),
  );
}

/**
 * Every result field is recorded unless it is listed above, so a new one
 * shows up as a difference. From `analytics` only the token usage is kept.
 */
async function pick(source: object): Promise<Record<string, unknown>> {
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(source)) {
    if (OMITTED.has(key)) {
      continue;
    }
    const value = await (source as Record<string, unknown>)[key];
    if (value === undefined) {
      continue;
    }
    if (key === "analytics") {
      const { tokenUsage } = value as { tokenUsage?: unknown };
      if (tokenUsage !== undefined) {
        out.analyticsTokenUsage = tokenUsage;
      }
    } else if (key === "toolExecutions" || key === "events") {
      out[key] = stable(value);
    } else if (key === "metadata") {
      out[key] = stable(value);
    } else {
      out[key] = value;
    }
  }
  return out;
}

function describeError(error: unknown): Record<string, unknown> {
  if (!(error instanceof Error)) {
    return { message: String(error) };
  }
  const extra = error as Error & Record<string, unknown>;
  const out: Record<string, unknown> = {
    class: error.constructor.name,
    name: error.name,
    message: error.message,
  };
  for (const field of [
    "code",
    "status",
    "statusCode",
    "retriable",
    "retryable",
    "provider",
  ]) {
    if (extra[field] !== undefined) {
      out[field] = extra[field];
    }
  }
  return out;
}

const record: Record<string, unknown> = {};
const events: unknown[] = [];
try {
  const neurolink = new NeuroLink();
  const toolEvents: unknown[] = [];
  for (const event of ["tool:start", "tool:end"]) {
    neurolink.getEventEmitter().on(event, (payload: unknown) => {
      toolEvents.push({ event, ...(stable(payload) as object) });
      record.toolEvents = toolEvents;
    });
  }
  if (parityCase.entry === "sdk.generate") {
    record.result = await pick(await neurolink.generate(options));
  } else if (parityCase.entry === "sdk.stream") {
    record.events = events;
    const result = await neurolink.stream(options);
    for await (const chunk of result.stream) {
      events.push(chunk);
    }
    record.result = await pick(result);
  } else {
    throw new Error(`not an SDK entry: ${parityCase.entry}`);
  }
} catch (error) {
  record.error = describeError(error);
}

if (invocations.length) {
  record.toolInvocations = invocations;
}

// JSON has no NaN or Infinity and would write both as null.
const line = JSON.stringify(record, (_key, value) =>
  typeof value === "number" && !Number.isFinite(value) ? String(value) : value,
);
process.stdout.write(`\nPARITY_RECORD ${line}\n`, () => process.exit(0));
