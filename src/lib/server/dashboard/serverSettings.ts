/**
 * The voice server's settings as operators control them from the dashboard's
 * "Voice server" page (`/api/dashboard/admin/server/*`).
 *
 * Each setting is one environment variable from an allowlist. An operator's
 * value is an override, stored in the dashboard's pglite `server_settings`
 * table and written onto `process.env` for that key, so the code that already
 * reads the variable per request picks it up on the next call with no other
 * change. The process's own environment is snapshotted the first time this
 * module builds a service, before any override is applied: "reset" deletes
 * the override and restores that snapshot.
 *
 * Three classes (see `DashboardServerSettingClass`):
 *   live       written onto `process.env` at once; the next call uses it.
 *   restart    read once at startup (route construction, handler
 *              registration), so a saved value is held back until the next
 *              boot, where `load()` applies it before anything reads it.
 *              Applying it to the running process would leave half of the
 *              server on the old value and half on the new one.
 *   read-only  secrets and infrastructure: only "set" / "not set" is
 *              reported, never a value, and nothing can change them here.
 *
 * Every value is checked against its key before it is stored or applied
 * (`checkValue`); a model id is checked against what the provider itself
 * lists for the house key (the same listing as
 * `GET /api/dashboard/providers/:id/models`). Every change is appended to
 * `server_settings_audit` with the operator's email.
 */

import type {
  DashboardServerSetting,
  DashboardServerSettingCheck,
  DashboardServerSettingDefinition,
  DashboardServerSettingInput,
  DashboardServerSettingRow,
  DashboardServerSettings,
  DashboardServerSettingSource,
} from "../../types/index.js";
import { ProviderFactory } from "../../factories/providerFactory.js";
import {
  listConfiguredSTTProviders,
  resolveSTTEndpoints,
  resolveSTTProviderName,
} from "../../factories/sttDescriptors.js";
import { logger } from "../../utils/logger.js";
import type { DashboardBudget } from "./budget.js";
import { isHouseConfigured } from "./catalog.js";
import { listProviderModels } from "./providerModels.js";
import type { DashboardStore } from "./store/dashboardStore.js";

const REWRITE_PROVIDER = "NEUROLINK_STT_REWRITE_PROVIDER";
const REWRITE_MODEL = "NEUROLINK_STT_REWRITE_MODEL";
const OUTPUT_PROVIDER = "NEUROLINK_STT_OUTPUT_PROVIDER";
const OUTPUT_MODEL = "NEUROLINK_STT_OUTPUT_MODEL";
const STT_ENDPOINTS = "NEUROLINK_STT_ENDPOINTS";
const DAILY_BUDGET = "NEUROLINK_DASHBOARD_DAILY_BUDGET_USD";
const MAX_BUDGET_USD = 100_000;
const MAX_JSON_BYTES = 20_000;
/** A model or engine id: what providers and gateways actually use, nothing that could carry markup. */
const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,199}$/;
const ENDPOINT_FIELDS: ReadonlySet<string> = new Set([
  "baseURL",
  "model",
  "timeoutMs",
  "priorLanguageForm",
  "lidModel",
  "vocabularyPrompt",
  "languagePreferences",
]);

export const SERVER_SETTING_DEFINITIONS: readonly DashboardServerSettingDefinition[] =
  [
    // ── Correction ──
    {
      key: REWRITE_PROVIDER,
      label: "Second pass (LLM rewrite & smart formatting)",
      group: "correction",
      description:
        "The text provider that rewrites a transcript after the engine (punctuation, cleanup, meaning-based formatting). `none` turns every writing pass off for everyone, whatever a request asks for.",
      help: "Latency depends on the provider and model: a small, fast model keeps the corrected text close behind the final, and a slow one can hit the rewrite timeout. With writing off, corrected text arrives sooner, but only rule formatting and the decision model's choices apply (no punctuation beyond what the engine itself produces).",
      class: "live",
      kind: "writer",
      modelKey: REWRITE_MODEL,
      allowsNone: true,
      unsetMeans: "the server's default text provider writes",
    },
    {
      key: REWRITE_MODEL,
      label: "Second-pass model",
      group: "correction",
      description:
        "The model the second pass uses. A request's own rewrite model still wins.",
      class: "live",
      kind: "model",
      providerKey: REWRITE_PROVIDER,
      unsetMeans: "the provider's default model",
    },
    {
      key: OUTPUT_PROVIDER,
      label: "Output rendering provider",
      group: "correction",
      description:
        "The provider that renders a transcript into other languages or formats (`output`), often worth a stronger model than the rewrite.",
      class: "live",
      kind: "writer",
      modelKey: OUTPUT_MODEL,
      unsetMeans: "the second pass's provider",
    },
    {
      key: OUTPUT_MODEL,
      label: "Output rendering model",
      group: "correction",
      description: "The model output rendering uses.",
      class: "live",
      kind: "model",
      providerKey: OUTPUT_PROVIDER,
      unsetMeans: "the second pass's model",
    },
    {
      key: "NEUROLINK_STT_CORRECT_WHOLE",
      label: "Rewrite segmented results whole",
      group: "correction",
      description:
        "One rewrite over the whole transcript instead of one per line, for results that come in segments.",
      class: "live",
      kind: "boolean",
      unsetMeans: "off: segmented results are rewritten line by line",
    },
    // ── Engines ──
    {
      key: "NEUROLINK_STT_PROVIDER",
      label: "Default engine",
      group: "engines",
      description:
        "The STT engine a transcription that names none goes to: a shipped provider or a named endpoint.",
      class: "live",
      kind: "engine",
      unsetMeans: "the first configured engine in precedence order",
    },
    {
      key: "NEUROLINK_STT_FALLBACK_PROVIDER",
      label: "Fallback engine",
      group: "engines",
      description:
        "The engine a transcription that asks for no fallback hands over to when the primary is unsure of the language or comes back empty. A request's own fallback wins.",
      class: "live",
      kind: "engine",
      allowsNone: true,
      unsetMeans: "no fallback unless the request asks for one",
    },
    {
      key: "NEUROLINK_STT_VAD",
      label: "Voice activity detection",
      group: "engines",
      description:
        "Which detector finds speech in a live stream when the client names none.",
      class: "live",
      kind: "enum",
      allowed: ["auto", "silero", "energy"],
      unsetMeans: "auto",
    },
    {
      key: "NEUROLINK_STT_PREFERENCES",
      label: "Language preferences",
      group: "engines",
      description:
        "Weighs language identification by each person's languages (learned from their dictations; English, Hindi, Kannada, Tamil, Telugu, Malayalam until there is enough history). `shadow` only logs what it would choose; `on` applies it and learns. Sent only to endpoints with `languagePreferences: true`.",
      help: "Run `shadow` first to compare what it would choose with what the engine chose, before turning it `on`.",
      class: "live",
      kind: "enum",
      allowed: ["off", "shadow", "on"],
      unsetMeans: "off",
    },
    {
      key: STT_ENDPOINTS,
      label: "Named endpoints",
      group: "engines",
      description:
        "Self-hosted engines (OpenAI-compatible `/audio/transcriptions` servers), as a JSON object of name → { baseURL, model, timeoutMs, priorLanguageForm, lidModel, vocabularyPrompt, languagePreferences }. Handlers are registered once at startup.",
      class: "restart",
      kind: "json",
      unsetMeans: "no named endpoints",
    },
    // ── Decisions ──
    {
      key: "TYPESAFE_API_KEY",
      label: "TypeSafe (Jev) key",
      group: "decisions",
      description:
        "The decision provider the correction guard asks per dictionary candidate. The first configured decision provider is used; keys are secrets and stay in the server's environment.",
      class: "read-only",
      kind: "secret",
      unsetMeans: "not configured",
    },
    {
      key: "AI_GATEWAY_API_KEY",
      label: "AI Gateway key (TypeSafe)",
      group: "decisions",
      description: "TypeSafe's alternative key.",
      class: "read-only",
      kind: "secret",
      unsetMeans: "not configured",
    },
    // ── Evals & telemetry ──
    {
      key: "NEUROLINK_STT_EVAL_ENABLED",
      label: "Eval collection",
      group: "evals",
      description:
        "Mount the STT evaluation collector (`/v1/evals/stt`), which keeps every transcript pair it is sent. The routes are built at startup.",
      class: "restart",
      kind: "boolean",
      unsetMeans: "off",
    },
    {
      key: "NEUROLINK_STT_EVENTS_RATE_LIMIT",
      label: "App events per minute",
      group: "evals",
      description:
        "How many `/v1/evals/stt/events` posts one person may make per minute.",
      class: "restart",
      kind: "integer",
      min: 1,
      max: 100_000,
      unsetMeans: "60 per minute",
    },
    {
      key: "NEUROLINK_TELEMETRY_RATE_LIMIT",
      label: "Telemetry posts per minute",
      group: "evals",
      description:
        "How many OTLP posts (`/opentelemetry/v1/*`) one person may make per minute.",
      class: "restart",
      kind: "integer",
      min: 1,
      max: 100_000,
      unsetMeans: "1200 per minute",
    },
    {
      key: "NEUROLINK_STT_EVAL_DIR",
      label: "Eval store directory",
      group: "evals",
      description: "Where the collector writes. Infrastructure.",
      class: "read-only",
      kind: "secret",
      unsetMeans: "the default under the server's home",
    },
    {
      key: "NEUROLINK_STT_EVAL_LANGFUSE_PUBLIC_KEY",
      label: "Eval Langfuse public key",
      group: "evals",
      description: "Langfuse project the eval scores go to.",
      class: "read-only",
      kind: "secret",
      unsetMeans: "scores stay local",
    },
    {
      key: "NEUROLINK_STT_EVAL_LANGFUSE_SECRET_KEY",
      label: "Eval Langfuse secret key",
      group: "evals",
      description: "Langfuse project the eval scores go to.",
      class: "read-only",
      kind: "secret",
      unsetMeans: "scores stay local",
    },
    {
      key: "NEUROLINK_TELEMETRY_OTLP_ENDPOINT",
      label: "Telemetry forward target",
      group: "evals",
      description: "Where app telemetry is forwarded. Infrastructure.",
      class: "read-only",
      kind: "secret",
      unsetMeans: "telemetry routes answer 503",
    },
    {
      key: "NEUROLINK_TELEMETRY_OTLP_HEADERS",
      label: "Telemetry forward credentials",
      group: "evals",
      description: "Headers sent with forwarded telemetry.",
      class: "read-only",
      kind: "secret",
      unsetMeans: "none",
    },
    // ── Budget ──
    {
      key: DAILY_BUDGET,
      label: "Default daily budget",
      group: "budget",
      description:
        "What each person may spend per UTC day on the house keys, unless the Admin page gives them their own budget. Empty is no limit.",
      class: "live",
      kind: "usd",
      min: 0,
      max: MAX_BUDGET_USD,
      unsetMeans: "no limit",
    },
  ];

const DEFINITIONS_BY_KEY = new Map(
  SERVER_SETTING_DEFINITIONS.map((definition) => [definition.key, definition]),
);

/**
 * The process environment as it was before any override: captured once per
 * process, the first time a service is built, so a second service (a
 * watch-mode rebuild) never mistakes an override for the server's default.
 */
let originalEnv: ReadonlyMap<string, string | undefined> | undefined;

function snapshotOriginalEnv(): ReadonlyMap<string, string | undefined> {
  if (!originalEnv) {
    originalEnv = new Map(
      SERVER_SETTING_DEFINITIONS.map((definition) => [
        definition.key,
        process.env[definition.key],
      ]),
    );
  }
  return originalEnv;
}

export function serverSettingDefinition(
  key: string,
): DashboardServerSettingDefinition | undefined {
  return DEFINITIONS_BY_KEY.get(key);
}

function present(value: string | undefined): value is string {
  return typeof value === "string" && value.trim() !== "";
}

function writeEnv(key: string, value: string | undefined): void {
  if (value === undefined) {
    delete process.env[key];
  } else {
    process.env[key] = value;
  }
}

/** A daily budget as environment text: `null` for no limit. */
function budgetOf(text: string | undefined): number | null {
  if (!present(text)) {
    return null;
  }
  const parsed = Number(text.trim());
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
}

/** Whether an endpoints JSON text names a key anywhere (then it is not shown or edited here). */
function endpointsCarryKey(text: string | undefined): boolean {
  if (!present(text)) {
    return false;
  }
  try {
    const parsed: unknown = JSON.parse(text);
    return (
      typeof parsed === "object" &&
      parsed !== null &&
      Object.values(parsed).some(
        (entry) =>
          typeof entry === "object" && entry !== null && "apiKey" in entry,
      )
    );
  } catch {
    return false;
  }
}

/** Shipped STT providers that are configured, plus the named endpoints, plus every alias's canonical name. */
export function availableEngines(): string[] {
  return [...new Set(listConfiguredSTTProviders())];
}

function canonicalEngine(value: string): string | undefined {
  const canonical = resolveSTTProviderName(value);
  if (canonical) {
    return canonical;
  }
  const lower = value.trim().toLowerCase();
  return lower in resolveSTTEndpoints() ? lower : undefined;
}

/** The text providers a writer may name: generation providers with house credentials, by canonical id. */
export function availableWriters(): string[] {
  return ProviderFactory.getAllDescriptors()
    .filter(
      (descriptor) =>
        (descriptor.inferenceKinds ?? ["generate", "stream"]).includes(
          "generate",
        ) && isHouseConfigured(descriptor),
    )
    .map((descriptor) => descriptor.name)
    .sort();
}

function checkEndpointsJson(value: string): DashboardServerSettingCheck {
  if (Buffer.byteLength(value, "utf8") > MAX_JSON_BYTES) {
    return { ok: false, reason: `at most ${MAX_JSON_BYTES} bytes` };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    return { ok: false, reason: "not valid JSON" };
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return { ok: false, reason: "must be a JSON object of name → endpoint" };
  }
  const out: Record<string, Record<string, string | number | boolean>> = {};
  for (const [rawName, entry] of Object.entries(parsed)) {
    const name = rawName.trim().toLowerCase();
    if (!/^[a-z0-9][a-z0-9._-]{0,63}$/.test(name)) {
      return { ok: false, reason: "an endpoint name is not a plain id" };
    }
    if (resolveSTTProviderName(name)) {
      return {
        ok: false,
        reason: `"${name}" is a shipped provider's name; pick another`,
      };
    }
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
      return { ok: false, reason: `"${name}" must be an object` };
    }
    const fields = Object.entries(entry);
    if (fields.some(([field]) => field === "apiKey")) {
      return {
        ok: false,
        reason:
          "an endpoint key is a secret and cannot be set from the dashboard; keep that endpoint in the server's environment",
      };
    }
    const unknown = fields.find(([field]) => !ENDPOINT_FIELDS.has(field));
    if (unknown) {
      return {
        ok: false,
        reason: `"${name}" has an unknown field "${unknown[0]}"`,
      };
    }
    const cfg: Record<string, string | number | boolean> = {};
    for (const [field, fieldValue] of fields) {
      if (field === "baseURL") {
        if (typeof fieldValue !== "string") {
          return { ok: false, reason: `"${name}".baseURL must be a URL` };
        }
        try {
          const url = new URL(fieldValue.trim());
          if (url.protocol !== "http:" && url.protocol !== "https:") {
            return { ok: false, reason: `"${name}".baseURL must be http(s)` };
          }
          if (url.username || url.password) {
            return {
              ok: false,
              reason: `"${name}".baseURL must not carry credentials`,
            };
          }
        } catch {
          return { ok: false, reason: `"${name}".baseURL must be a URL` };
        }
        cfg.baseURL = fieldValue.trim();
      } else if (field === "timeoutMs") {
        if (
          typeof fieldValue !== "number" ||
          !Number.isInteger(fieldValue) ||
          fieldValue < 100 ||
          fieldValue > 600_000
        ) {
          return {
            ok: false,
            reason: `"${name}".timeoutMs must be 100 to 600000`,
          };
        }
        cfg.timeoutMs = fieldValue;
      } else if (
        field === "vocabularyPrompt" ||
        field === "languagePreferences"
      ) {
        if (typeof fieldValue !== "boolean") {
          return {
            ok: false,
            reason: `"${name}".${field} must be true or false`,
          };
        }
        cfg[field] = fieldValue;
      } else {
        if (
          typeof fieldValue !== "string" ||
          fieldValue.length === 0 ||
          fieldValue.length > 200 ||
          [...fieldValue].some((char) => char.charCodeAt(0) < 0x20)
        ) {
          return { ok: false, reason: `"${name}".${field} must be short text` };
        }
        cfg[field] = fieldValue;
      }
    }
    if (typeof cfg.baseURL !== "string") {
      return { ok: false, reason: `"${name}" needs a baseURL` };
    }
    out[name] = cfg;
  }
  return { ok: true, value: JSON.stringify(out) };
}

/** Whether `model` is one the provider serves for the house key. */
async function checkModel(
  provider: string | undefined,
  model: string,
  bootPair: { provider?: string; model?: string },
): Promise<DashboardServerSettingCheck> {
  if (model === "") {
    return { ok: true, value: "" };
  }
  if (!ID_PATTERN.test(model)) {
    return { ok: false, reason: "not a model id" };
  }
  // The pair the server started with is always accepted back.
  if (
    provider !== undefined &&
    bootPair.provider?.trim() === provider &&
    bootPair.model?.trim() === model
  ) {
    return { ok: true, value: model };
  }
  if (!provider || provider === "none") {
    return { ok: true, value: model };
  }
  const descriptor = ProviderFactory.getDescriptor(provider);
  if (!descriptor) {
    return { ok: false, reason: `unknown provider "${provider}"` };
  }
  const listing = await listProviderModels({
    providerId: descriptor.name,
    descriptor,
    operator: true,
  });
  if (!listing.available) {
    return {
      ok: false,
      reason: `${descriptor.name} is not available now${listing.reason ? `: ${listing.reason}` : ""}`,
    };
  }
  if (
    listing.source === "live" &&
    listing.models.length > 0 &&
    !listing.models.includes(model)
  ) {
    return {
      ok: false,
      reason: `${descriptor.name} does not list "${model}"`,
    };
  }
  return { ok: true, value: model };
}

export class DashboardServerSettingsService {
  private readonly original: ReadonlyMap<string, string | undefined>;
  /** `restart` keys: the value this process booted with (after its overrides). */
  private readonly booted = new Map<string, string | undefined>();
  /** `restart` keys whose running value came from an override. */
  private readonly bootOverrides = new Set<string>();
  private overrides = new Map<string, DashboardServerSettingRow>();
  readonly startedAt = new Date().toISOString();

  constructor(
    private readonly store: DashboardStore,
    private readonly budget: DashboardBudget,
  ) {
    this.original = snapshotOriginalEnv();
  }

  /**
   * Apply every stored override: at boot, before routes and handlers read
   * the environment. A stored value that no longer passes the cheap checks
   * (a malformed row) is skipped with a warning, never applied.
   */
  async load(): Promise<void> {
    const rows = await this.store.serverSettings.list();
    this.overrides = new Map();
    for (const row of rows) {
      const definition = DEFINITIONS_BY_KEY.get(row.key);
      if (!definition || definition.class === "read-only") {
        continue;
      }
      const check =
        definition.kind === "json"
          ? checkEndpointsJson(row.value)
          : definition.kind === "usd"
            ? row.value === "" || budgetOf(row.value) !== null
              ? { ok: true as const, value: row.value }
              : { ok: false as const, reason: "not an amount" }
            : row.value === "" || ID_PATTERN.test(row.value)
              ? { ok: true as const, value: row.value }
              : { ok: false as const, reason: "malformed" };
      if (!check.ok) {
        logger.warn(
          "[Dashboard] a stored server setting was skipped: it no longer passes its check",
          { key: row.key },
        );
        continue;
      }
      this.overrides.set(row.key, row);
      writeEnv(row.key, check.value);
      if (definition.class === "restart") {
        this.bootOverrides.add(row.key);
      }
      if (definition.kind === "usd") {
        this.budget.setDefaultDailyLimit(budgetOf(check.value));
      }
    }
    for (const definition of SERVER_SETTING_DEFINITIONS) {
      if (definition.class === "restart") {
        this.booted.set(definition.key, process.env[definition.key]);
      }
    }
    if (rows.length > 0) {
      logger.info("[Dashboard] applied the operators' server settings", {
        keys: [...this.overrides.keys()],
      });
    }
  }

  /** Whether `POST restart` brings the process back: only under a supervisor that restarts a failed exit. */
  restartSupport(): { supported: boolean; reason?: string } {
    if (present(process.env.INVOCATION_ID)) {
      return { supported: true };
    }
    return {
      supported: false,
      reason:
        "this server is not running under systemd, so nothing would start it again; restart it where it runs",
    };
  }

  private desired(key: string): string | undefined {
    const row = this.overrides.get(key);
    return row ? row.value : this.original.get(key);
  }

  restartRequired(): boolean {
    return SERVER_SETTING_DEFINITIONS.some(
      (definition) =>
        definition.class === "restart" &&
        this.desired(definition.key) !== this.booted.get(definition.key),
    );
  }

  /** Every setting, with what the running process uses. Values of read-only keys never appear. */
  async describe(): Promise<DashboardServerSettings> {
    const lastChanges = await this.store.serverSettings.lastChanges();
    const engines = availableEngines();
    const writers = availableWriters();
    const settings = SERVER_SETTING_DEFINITIONS.map(
      (definition): DashboardServerSetting => {
        const key = definition.key;
        const running = process.env[key];
        const set = present(running);
        const lastChange = lastChanges.get(key);
        if (definition.class === "read-only") {
          return {
            key,
            label: definition.label,
            group: definition.group,
            description: definition.description,
            class: definition.class,
            kind: definition.kind,
            value: null,
            set,
            source: set ? "env" : "default",
            serverDefault: null,
            unsetMeans: definition.unsetMeans,
            restartRequired: false,
            editable: false,
          };
        }
        const original = this.original.get(key);
        const runningFromOverride =
          definition.class === "restart"
            ? this.bootOverrides.has(key)
            : this.overrides.has(key);
        const source: DashboardServerSettingSource = runningFromOverride
          ? "override"
          : present(original)
            ? "env"
            : "default";
        const desired = this.desired(key);
        const restartRequired =
          definition.class === "restart" && desired !== running;
        const keyed =
          definition.kind === "json" &&
          (endpointsCarryKey(original) || endpointsCarryKey(running));
        const allowed =
          definition.kind === "engine"
            ? definition.allowsNone
              ? ["none", ...engines]
              : engines
            : definition.kind === "writer"
              ? definition.allowsNone
                ? ["none", ...writers]
                : writers
              : definition.allowed
                ? [...definition.allowed]
                : undefined;
        return {
          key,
          label: definition.label,
          group: definition.group,
          description: definition.description,
          ...(definition.help ? { help: definition.help } : {}),
          class: definition.class,
          kind: definition.kind,
          value: keyed ? null : (running ?? null),
          set: present(running),
          source,
          serverDefault: keyed ? null : (original ?? null),
          unsetMeans: definition.unsetMeans,
          ...(restartRequired
            ? { pending: keyed ? null : (desired ?? null) }
            : {}),
          restartRequired,
          ...(allowed ? { allowed } : {}),
          ...(definition.min !== undefined ? { min: definition.min } : {}),
          ...(definition.max !== undefined ? { max: definition.max } : {}),
          ...(definition.providerKey
            ? { providerKey: definition.providerKey }
            : {}),
          ...(definition.modelKey ? { modelKey: definition.modelKey } : {}),
          editable: !keyed,
          ...(keyed
            ? {
                notEditableReason:
                  "an endpoint carries a key, so the list stays in the server's environment and is not shown here",
              }
            : {}),
          ...(lastChange ? { lastChange } : {}),
        };
      },
    );
    return {
      settings,
      restartRequired: this.restartRequired(),
      restart: this.restartSupport(),
      startedAt: this.startedAt,
    };
  }

  /** The running value of a writer's provider, as the model check needs it. */
  private runningProvider(key: string): string | undefined {
    const value = process.env[key]?.trim();
    if (!value && key === OUTPUT_PROVIDER) {
      return process.env[REWRITE_PROVIDER]?.trim() || undefined;
    }
    return value || undefined;
  }

  /** Check one value against its key. Async: a model id is checked against the provider's live listing. */
  async checkValue(
    definition: DashboardServerSettingDefinition,
    raw: unknown,
    providerForModel?: string,
  ): Promise<DashboardServerSettingCheck> {
    if (typeof raw !== "string") {
      return { ok: false, reason: "send { value: <text> }" };
    }
    const value = raw.trim();
    switch (definition.kind) {
      case "secret":
        return { ok: false, reason: "this setting is read-only" };
      case "boolean": {
        const lower = value.toLowerCase();
        if (["1", "true", "on", "yes"].includes(lower)) {
          return { ok: true, value: "1" };
        }
        if (["0", "false", "off", "no"].includes(lower)) {
          return { ok: true, value: "0" };
        }
        return { ok: false, reason: "must be on or off" };
      }
      case "enum":
        return definition.allowed?.includes(value.toLowerCase())
          ? { ok: true, value: value.toLowerCase() }
          : {
              ok: false,
              reason: `must be one of ${(definition.allowed ?? []).join(", ")}`,
            };
      case "integer": {
        const parsed = /^\d{1,9}$/.test(value) ? Number(value) : Number.NaN;
        const min = definition.min ?? 0;
        const max = definition.max ?? Number.MAX_SAFE_INTEGER;
        return Number.isInteger(parsed) && parsed >= min && parsed <= max
          ? { ok: true, value: String(parsed) }
          : {
              ok: false,
              reason: `must be a whole number from ${min} to ${max}`,
            };
      }
      case "usd": {
        if (value === "" || value.toLowerCase() === "none") {
          return { ok: true, value: "" };
        }
        const parsed = /^\d{1,6}(\.\d{1,4})?$/.test(value)
          ? Number(value)
          : Number.NaN;
        return Number.isFinite(parsed) &&
          parsed >= 0 &&
          parsed <= MAX_BUDGET_USD
          ? { ok: true, value: String(parsed) }
          : {
              ok: false,
              reason: `must be empty (no limit) or US dollars from 0 to ${MAX_BUDGET_USD}`,
            };
      }
      case "json":
        return checkEndpointsJson(value);
      case "engine": {
        if (definition.allowsNone && value.toLowerCase() === "none") {
          return { ok: true, value: "none" };
        }
        if (!ID_PATTERN.test(value)) {
          return { ok: false, reason: "not an engine name" };
        }
        const canonical = canonicalEngine(value);
        if (!canonical || !availableEngines().includes(canonical)) {
          return {
            ok: false,
            reason: `"${value}" is not an engine this server has configured`,
          };
        }
        return { ok: true, value: canonical };
      }
      case "writer": {
        if (value.toLowerCase() === "none") {
          return definition.allowsNone
            ? { ok: true, value: "none" }
            : {
                ok: false,
                reason: "this writer cannot be turned off; reset it instead",
              };
        }
        if (!ID_PATTERN.test(value)) {
          return { ok: false, reason: "not a provider id" };
        }
        const descriptor = ProviderFactory.getDescriptor(value);
        if (!descriptor || !availableWriters().includes(descriptor.name)) {
          return {
            ok: false,
            reason: `"${value}" is not a text provider this server has credentials for`,
          };
        }
        return { ok: true, value: descriptor.name };
      }
      case "model": {
        const providerKey = definition.providerKey ?? "";
        const provider = providerForModel ?? this.runningProvider(providerKey);
        const bootProviderKey =
          providerKey === OUTPUT_PROVIDER &&
          !present(this.original.get(OUTPUT_PROVIDER))
            ? REWRITE_PROVIDER
            : providerKey;
        return checkModel(provider, value, {
          provider: this.original.get(bootProviderKey),
          model: this.original.get(definition.key),
        });
      }
    }
  }

  /** Store, audit and (for a live key) apply one checked value. */
  private async store1(
    definition: DashboardServerSettingDefinition,
    value: string,
    by: string,
  ): Promise<void> {
    const old = process.env[definition.key];
    const previousOverride = this.overrides.get(definition.key);
    await this.store.serverSettings.set(definition.key, value, by);
    await this.store.serverSettings.appendAudit({
      by,
      key: definition.key,
      action: "set",
      oldValue:
        definition.class === "restart"
          ? (previousOverride?.value ??
            this.original.get(definition.key) ??
            null)
          : (old ?? null),
      newValue: value,
    });
    this.overrides.set(definition.key, {
      key: definition.key,
      value,
      updated_by: by,
      updated_at: new Date().toISOString(),
    });
    if (definition.class === "live") {
      writeEnv(definition.key, value);
      if (definition.kind === "usd") {
        this.budget.setDefaultDailyLimit(budgetOf(value));
      }
    }
  }

  /**
   * Set an override. A `writer` may carry its model; a writer switched to
   * another provider without one falls back to that provider's default
   * model, so a model id never travels to a provider that does not serve it.
   */
  async set(
    key: string,
    input: Partial<DashboardServerSettingInput>,
    by: string,
  ): Promise<DashboardServerSettingCheck> {
    const definition = DEFINITIONS_BY_KEY.get(key);
    if (!definition) {
      return { ok: false, reason: "not a setting this page controls" };
    }
    if (definition.class === "read-only") {
      return { ok: false, reason: "this setting is read-only" };
    }
    if (
      definition.kind === "json" &&
      (endpointsCarryKey(this.original.get(key)) ||
        endpointsCarryKey(process.env[key]))
    ) {
      return {
        ok: false,
        reason:
          "an endpoint carries a key, so the list stays in the server's environment",
      };
    }
    const checked = await this.checkValue(definition, input.value);
    if (!checked.ok) {
      return checked;
    }
    if (definition.kind === "writer" && definition.modelKey) {
      const modelDefinition = DEFINITIONS_BY_KEY.get(definition.modelKey);
      if (!modelDefinition) {
        return { ok: false, reason: "no model setting for this writer" };
      }
      let model: string | undefined;
      if (input.model !== undefined) {
        if (checked.value === "none") {
          return {
            ok: false,
            reason: "writing is off; choose a provider to choose a model",
          };
        }
        const modelCheck = await this.checkValue(
          modelDefinition,
          input.model,
          checked.value,
        );
        if (!modelCheck.ok) {
          return { ok: false, reason: `model: ${modelCheck.reason}` };
        }
        model = modelCheck.value;
      } else if (
        checked.value !== "none" &&
        checked.value !== this.runningProvider(key)
      ) {
        model = "";
      }
      await this.store1(definition, checked.value, by);
      if (
        model !== undefined &&
        model !== (process.env[modelDefinition.key] ?? "")
      ) {
        await this.store1(modelDefinition, model, by);
      }
      return checked;
    }
    await this.store1(definition, checked.value, by);
    return checked;
  }

  /** Remove the override: a live key gets back the value the process started with. */
  async reset(key: string, by: string): Promise<DashboardServerSettingCheck> {
    const definition = DEFINITIONS_BY_KEY.get(key);
    if (!definition || definition.class === "read-only") {
      return { ok: false, reason: "not a setting this page controls" };
    }
    const hadOverride = this.overrides.has(key);
    const old =
      definition.class === "restart"
        ? (this.overrides.get(key)?.value ?? null)
        : (process.env[key] ?? null);
    await this.store.serverSettings.delete(key);
    this.overrides.delete(key);
    const original = this.original.get(key);
    if (hadOverride) {
      await this.store.serverSettings.appendAudit({
        by,
        key,
        action: "reset",
        oldValue: old,
        newValue: original ?? null,
      });
    }
    if (definition.class === "live") {
      writeEnv(key, original);
      if (definition.kind === "usd") {
        this.budget.setDefaultDailyLimit(budgetOf(original));
      }
    }
    return { ok: true, value: original ?? "" };
  }

  async recordRestart(by: string): Promise<void> {
    await this.store.serverSettings.appendAudit({
      by,
      key: "server",
      action: "restart",
      oldValue: null,
      newValue: null,
    });
  }
}
