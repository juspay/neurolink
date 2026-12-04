/**
 * NeuroLink Dashboard — wire types shared by the server routes under
 * `/api/auth/*` and `/api/dashboard/*` and the SvelteKit app in `dashboard/`.
 *
 * This file is deliberately self-contained (no imports from other type files)
 * so the dashboard can type-import it directly as its single source of truth.
 * Every exported name carries the `Dashboard` prefix (CLAUDE.md rule 9).
 */

export type DashboardInferenceKind =
  | "generate"
  | "stream"
  | "decide"
  | "transcribe"
  | "embed";

export type DashboardProviderHealth =
  | "live"
  | "degraded"
  | "down"
  | "unknown"
  | "unconfigured";

/** The signed-in person, as the session cookie resolves them. */
export type DashboardUser = {
  /** Google `sub`, stable across sign-ins. */
  id: string;
  email: string;
  name: string;
  picture?: string;
  /** Listed in `NEUROLINK_DASHBOARD_OPERATORS`: may change MCP servers and see admin views. */
  operator: boolean;
};

/**
 * What a session cookie stands for once it is re-checked against the user's
 * record: nothing (`none`), a person still admitted, a person an operator
 * disabled, or a session that no longer holds (the user left the allowlist,
 * or their record is gone). The last two are revoked when they are found.
 */
export type DashboardSessionAdmission =
  | { state: "none" }
  | { state: "admitted"; sessionId: string; user: DashboardUser }
  | { state: "disabled"; sessionId: string; user: DashboardUser }
  | { state: "revoked" };

export type DashboardBudgetStatus = {
  /**
   * House-key allowance per user per UTC day, in USD; `null` when no limit
   * applies (the default: an operator sets one globally or per user).
   */
  dailyLimitUsd: number | null;
  /** Where the limit comes from: none at all, the server-wide default, or a per-user setting. */
  limitSource: DashboardBudgetLimitSource;
  spentUsd: number;
  /** `null` when no limit applies. */
  remainingUsd: number | null;
  /** ISO timestamp of the next UTC midnight. */
  resetsAt: string;
  /** Providers for which this user has an own key; calls to them never count against the budget. */
  ownKeyProviders: string[];
};

/** `GET /api/auth/me` */
export type DashboardSessionInfo = {
  user: DashboardUser;
  budget: DashboardBudgetStatus;
  /** Server build + feature flags the UI adapts to. */
  server: {
    version: string;
    ownKeysEnabled: boolean;
    stdioMcpAllowed: boolean;
  };
};

export type DashboardProviderInfo = {
  id: string;
  name: string;
  kinds: DashboardInferenceKind[];
  configured: boolean;
  health: DashboardProviderHealth;
  /** One line a person can act on, e.g. "429 RESOURCE_EXHAUSTED · 3 min ago" or "no key". */
  note?: string;
  defaultModel?: string;
  models: string[];
  /** True when the signed-in user has stored an own key for this provider. */
  ownKey: boolean;
  /**
   * Which group a picker lists it under: `"server"` when the house
   * environment really sets it up, `"yours"` when the user's own key or
   * endpoint does (an own key wins at call time). Absent when unconfigured.
   */
  origin?: DashboardProviderOrigin;
  /** A custom OpenAI-compatible endpoint the user saved; its id is `custom:<slug>`. */
  custom?: boolean;
  /** The provider takes a base URL (a gateway, a local runtime, an OpenAI-compatible endpoint). */
  acceptsBaseURL?: boolean;
  /**
   * The provider runs with no key (a local runtime, LiteLLM): an own entry for
   * it needs a base URL and may leave the key out. Absent: the key is required.
   */
  keyless?: boolean;
  /** A custom endpoint's base URL, as saved (never carries a key). */
  baseURL?: string;
  /**
   * `false` when a recent call or listing showed the provider cannot serve
   * this user right now (a spent budget, a refused key, a failed listing);
   * `unavailableReason` says why. Absent when nothing is known yet: the
   * catalog never probes, the models route does.
   */
  available?: boolean;
  unavailableReason?: string;
};

/** The two groups a provider picker shows. */
export type DashboardProviderOrigin = "server" | "yours";

/** Where `GET /api/dashboard/providers/:id/models` got its list. */
export type DashboardModelListSource = "live" | "catalog" | "none";

/** `GET /api/dashboard/providers/:id/models`. */
export type DashboardProviderModels = {
  models: string[];
  /** `live`: the provider listed them itself; `catalog`: the package's static list; `none`: nothing, type the id. */
  source: DashboardModelListSource;
  defaultModel?: string;
  /** One line on why the list is not live, never upstream text. */
  detail?: string;
  /**
   * Whether a picker may offer the provider now: the credentials are present
   * and its live check passed (the listing answered, or for a provider that
   * cannot list, nothing has refused it), and no call refused it in the last
   * ten minutes. `reason` says why not.
   */
  available: boolean;
  /** `true` when the provider itself answered with this key; `false` for a provider with no check, offered on configuration alone. */
  verified: boolean;
  reason?: string;
};

/** A provider (for one credential identity) a recent call found unusable: a spent budget or a refused key. */
export type DashboardProviderRefusal = {
  code: string;
  reason: string;
  /** Epoch ms after which the provider is offered again. */
  until: number;
};

/** `PUT /api/dashboard/endpoints/:slug`: a custom OpenAI-compatible endpoint. */
export type DashboardCustomEndpointInput = {
  name: string;
  baseURL: string;
  /** Optional: a keyless endpoint is stored with none. */
  apiKey?: string;
};

/** A saved custom endpoint as the browser sees it: last4 only, never the key. */
export type DashboardCustomEndpoint = {
  /** `custom:<slug>`, the provider id the catalog, the models route and the agent routes take. */
  id: string;
  slug: string;
  name: string;
  baseURL: string;
  last4: string;
  createdAt: string;
};

/** Where the dashboard's model listing asks: a base URL and the key a call would send. Server-side only. */
export type DashboardModelDiscoveryTarget = {
  /** Which listing wire: OpenAI `/models`, Ollama `/api/tags`, Anthropic `/v1/models`, Google `/v1beta/models`. */
  style: "openai" | "ollama" | "anthropic" | "google";
  baseURL: string;
  apiKey?: string;
  /** The base URL came from the user (their key or endpoint): checked before each request. */
  userSupplied: boolean;
};

/** One cached model listing. */
export type DashboardModelCacheEntry = {
  result: DashboardProviderModels;
  expiresAt: number;
};

/** A custom endpoint with its key, for a call or a model listing; server-side only, never sent to the browser. */
export type DashboardResolvedEndpoint = {
  id: string;
  name: string;
  baseURL: string;
  apiKey?: string;
};

/** Whether a user-supplied base URL may be dialled: http(s), and a public address. */
export type DashboardBaseUrlCheck =
  | { ok: true; baseURL: string }
  | { ok: false; reason: string };

export type DashboardDecisionProviderInfo = {
  id: string;
  name: string;
  configured: boolean;
  isDefault: boolean;
  model?: string;
  limits?: {
    maxStateTokens?: number;
    maxQuestions?: number;
    advisory?: boolean;
    media?: { maxImages?: number; video?: boolean; audio?: boolean };
  };
};

export type DashboardSttProviderInfo = {
  id: string;
  name: string;
  configured: boolean;
  isDefault: boolean;
  streaming: boolean;
};

/** `GET /api/dashboard/catalog` */
export type DashboardCatalog = {
  providers: DashboardProviderInfo[];
  decisionProviders: DashboardDecisionProviderInfo[];
  sttProviders: DashboardSttProviderInfo[];
  /** Human-readable summary of what is running on defaults, for the Home banner; empty when nothing is. */
  defaultsNotice: string[];
  generatedAt: string;
};

export type DashboardAgentInput = {
  name: string;
  description?: string;
  systemPrompt: string;
  provider: string;
  model?: string;
  temperature?: number;
  /** Built-in / custom tool names the agent may call. */
  tools: string[];
  /** Names of registered external MCP servers. */
  mcpServers: string[];
  skills: string[];
  /** Knowledge collection ids attached as a `search_knowledge_base` tool. */
  collections: string[];
  /** Require human approval before tool execution. */
  hitl: boolean;
};

export type DashboardAgent = DashboardAgentInput & {
  id: string;
  userId: string;
  runs: number;
  createdAt: string;
  updatedAt: string;
};

/** `GET /api/dashboard/keys` — never carries the key itself. */
export type DashboardUserKey = {
  provider: string;
  last4: string;
  createdAt: string;
  /** The base URL stored with the key, when the provider takes one. */
  baseURL?: string;
  /** A custom endpoint's display name. */
  name?: string;
};

export type DashboardUserKeyInput = {
  provider: string;
  apiKey: string;
  /** Optional provider-specific extras (a base URL, a region, an account id). */
  extra?: Record<string, string>;
};

export type DashboardUsageByProvider = {
  provider: string;
  model?: string;
  requests: number;
  tokensIn: number;
  tokensOut: number;
  costUsd: number;
  /** Whether these calls ran on the user's own key (not budgeted) or the house key. */
  ownKey: boolean;
};

/** `GET /api/dashboard/usage?days=7` */
export type DashboardUsageSummary = {
  from: string;
  to: string;
  totals: {
    requests: number;
    tokensIn: number;
    tokensOut: number;
    costUsd: number;
  };
  byDay: Array<{
    day: string;
    requests: number;
    costUsd: number;
    tokensIn: number;
    tokensOut: number;
  }>;
  byProvider: DashboardUsageByProvider[];
  budget: DashboardBudgetStatus;
};

export type DashboardApiErrorCode =
  | "DASHBOARD_UNAUTHENTICATED"
  | "DASHBOARD_FORBIDDEN"
  | "DASHBOARD_NOT_ALLOWLISTED"
  | "DASHBOARD_BUDGET_EXCEEDED"
  | "DASHBOARD_VALIDATION"
  | "DASHBOARD_NOT_FOUND"
  | "DASHBOARD_PROVIDER_UNAVAILABLE"
  | "DASHBOARD_ENDPOINT_REFUSED"
  | "DASHBOARD_CSRF"
  | "DASHBOARD_USER_DISABLED";

export type DashboardApiError = {
  code: DashboardApiErrorCode;
  message: string;
  details?: Record<string, unknown>;
};

/** Server-side configuration, resolved from the environment by `resolveDashboardConfig()`. */
export type DashboardConfig = {
  enabled: boolean;
  /** Absolute path of the built SPA (`dist/dashboard` by default). */
  staticDir: string;
  publicUrl: string;
  google: {
    clientId: string;
    clientSecret: string;
    /** OIDC issuer; Google's in production, a loopback stand-in in tests. */
    issuer: string;
  };
  allowedDomains: string[];
  allowedEmails: string[];
  operators: string[];
  /** ≥32 bytes; HMAC for cookies and the AES key for stored provider keys. */
  secret: string;
  /** `NEUROLINK_DASHBOARD_DAILY_BUDGET_USD`; `null` (unset) means no server-wide limit. */
  dailyBudgetUsd: number | null;
  /**
   * Client ids that may use app sign-in (`/api/auth/app/*`): `vaani` built in,
   * plus `NEUROLINK_DASHBOARD_APP_CLIENTS` (`id` or `id:Display Name`, comma-separated).
   */
  appClients: DashboardAppClient[];
  /** pglite data directory. */
  dbDir: string;
  sessionTtlSeconds: number;
  /** `secure` cookie flag; false only on loopback dev. */
  secureCookies: boolean;
  /**
   * `GET /api/auth/dev-login?email=` mints a session without Google. Only
   * ever true on a loopback host started with `--allow-unauthenticated` and
   * no Google client configured, for local UI development.
   */
  devLoginEnabled: boolean;
  /** `REDIS_URL` when set: sessions live in Redis instead of memory. */
  redisUrl?: string;
  /**
   * `NEUROLINK_DASHBOARD_MONITOR_TOKEN_SHA256`: the SHA-256 (hex) of the
   * monitor's bearer token. Set, the token reads `GET <base>/monitor/summary`
   * on a direct connection and posts canary recordings; it opens nothing else.
   */
  monitorTokenSha256?: string;
};

/** One thing wrong with the dashboard's environment, printed by the CLI before it refuses to start. */
export type DashboardConfigError = {
  /** The variable (or flag) at fault, e.g. `NEUROLINK_DASHBOARD_SECRET`. */
  variable: string;
  message: string;
};

/** Facts about the server start that the environment alone cannot tell `resolveDashboardConfig()`. */
export type DashboardConfigOverrides = {
  /** `--dashboard` was passed; same as `NEUROLINK_DASHBOARD=1`. */
  enabled?: boolean;
  /** `--dashboard-dir`; wins over `NEUROLINK_DASHBOARD_STATIC_DIR`. */
  staticDir?: string;
  /** The host the server binds; decides what may be relaxed on loopback. */
  host?: string;
  /** The port the server binds; completes the default public URL on loopback. */
  port?: number;
  /** `--allow-unauthenticated`: on loopback, permits a missing Google client (dev-login). */
  allowUnauthenticated?: boolean;
};

/** What `resolveDashboardConfig()` returns: the config when the feature is on, and every problem found. */
export type DashboardConfigResolution = {
  /** `NEUROLINK_DASHBOARD` / `--dashboard` asked for the dashboard. */
  enabled: boolean;
  /** `null` when the dashboard is off; otherwise the best config the environment allows, errors included. */
  config: DashboardConfig | null;
  /** Non-empty means the server must not start with the dashboard on. */
  errors: DashboardConfigError[];
  /** Things worth printing that do not stop the server. */
  warnings: string[];
};

/** What the short-lived `nl_dash_oidc` cookie carries between the redirect and the callback. */
export type DashboardOidcState = {
  state: string;
  nonce: string;
  codeVerifier: string;
  /** Epoch milliseconds; the cookie is refused after ten minutes. */
  issuedAt: number;
  /** Same-origin path to land on after the callback (`/agents/42`); `/` when absent. */
  returnTo?: string;
};

/** The part of the issuer's `/.well-known/openid-configuration` the login flow uses. */
export type DashboardOidcDiscovery = {
  issuer: string;
  authorizationEndpoint: string;
  tokenEndpoint: string;
  jwksUri: string;
};

/** The claims of a verified ID token that the dashboard keeps. */
export type DashboardIdentity = {
  /** `sub` */
  id: string;
  email: string;
  name: string;
  picture?: string;
  /** Google Workspace hosted domain, when the account has one. */
  hd?: string;
};

/** Why an identity was admitted, or that it was not. */
export type DashboardAllowlistDecision =
  | { allowed: true; matchedBy: "domain" | "email" }
  | { allowed: false };

/** A stored provider key as the store holds it: ciphertext only, never the key. */
export type DashboardStoredKey = {
  userId: string;
  provider: string;
  ciphertext: string;
  iv: string;
  tag: string;
  last4: string;
  extra: Record<string, string>;
  createdAt: string;
};

/** A provider key after `UserKeysRepo.getDecrypted()`; handled only by the credentials resolver. */
export type DashboardDecryptedKey = {
  apiKey: string;
  extra: Record<string, string>;
};

/** A stored dashboard user. */
export type DashboardUserRecord = {
  id: string;
  email: string;
  name: string;
  picture?: string;
  /** Google Workspace hosted domain at the last sign-in; what the allowlist re-checks on an app refresh. */
  hd?: string;
  firstSeen: string;
  lastSeen: string;
  /** Set by an operator: every session and app token of the user is refused. */
  disabled: boolean;
  /** The per-user budget an operator set; absent means the server-wide default applies. */
  budget?: DashboardUserBudgetOverride;
};

/** Token counts of one call, as the ledger records them. */
export type DashboardUsageTokens = {
  input: number;
  output: number;
};

/** One ledger row. */
export type DashboardUsageRecord = {
  userId: string;
  /** `YYYY-MM-DD`, UTC. */
  day: string;
  provider: string;
  model: string;
  requests: number;
  tokensIn: number;
  tokensOut: number;
  costUsd: number;
  ownKey: boolean;
};

/** `DashboardBudget.check()`. */
export type DashboardBudgetCheck = {
  allowed: boolean;
  status: DashboardBudgetStatus;
};

/**
 * What the credentials resolver hands a call: the user's own key as the
 * provider's per-request `credentials` slice, or nothing (the house key, with
 * the budget armed).
 */
export type DashboardCredentialsResolution =
  | {
      source: "own";
      credentials: Record<string, Record<string, string>>;
    }
  | { source: "house" };

/** `checkDashboardMcpPolicy()`. */
export type DashboardMcpPolicyDecision =
  | { allowed: true }
  | { allowed: false; message: string };

/** A `users` row as the store's SQL returns it (timestamps already rendered as ISO strings). */
export type DashboardUserRow = {
  id: string;
  email: string;
  name: string;
  picture: string | null;
  hd: string | null;
  first_seen: string;
  last_seen: string;
  disabled: boolean | null;
  budget_override: boolean | null;
  daily_budget_usd: number | null;
};

/** A `user_keys` row: ciphertext only. */
export type DashboardKeyRow = {
  user_id: string;
  provider: string;
  ciphertext: string;
  iv: string;
  tag: string;
  last4: string;
  extra_json: string | null;
  created_at: string;
};

/** An `agents` row; the list columns are JSON text. */
export type DashboardAgentRow = {
  id: string;
  user_id: string;
  name: string;
  description: string | null;
  system_prompt: string;
  provider: string;
  model: string | null;
  temperature: number | null;
  tools_json: string;
  mcp_servers_json: string;
  skills_json: string;
  collections_json: string;
  hitl: boolean;
  runs: number;
  created_at: string;
  updated_at: string;
};

/** A `usage_ledger` row with its numerics cast to JS numbers in SQL. */
export type DashboardLedgerRow = {
  user_id: string;
  day: string;
  provider: string;
  model: string;
  requests: number;
  tokens_in: number;
  tokens_out: number;
  cost_usd: number;
  own_key: boolean;
};

/** `POST /api/mcp/servers` body: a server to register from the dashboard or any API client. */
export type DashboardMcpServerRegistration = {
  name: string;
  transport: "stdio" | "sse" | "websocket" | "http";
  description?: string;
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  url?: string;
  headers?: Record<string, string>;
  timeout?: number;
};

/**
 * What the SQL client behind the store must offer; pglite satisfies it.
 * `query` is one parameterised statement (the extended protocol, which refuses
 * a script); `exec` runs a multi-statement script such as a migration.
 */
export type DashboardSqlClient = {
  query<T>(sql: string, params?: unknown[]): Promise<{ rows: T[] }>;
  exec(sql: string): Promise<unknown>;
  close(): Promise<void>;
};

/** Options of the dashboard authentication middleware. */
export type DashboardAuthMiddlewareOptions = {
  /** Route prefix the API lives under (`/api`); everything outside it and `/v1` is public. */
  basePath: string;
  /** `NEUROLINK_SERVER_API_KEY` values; a bearer or `X-API-Key` match admits a request without a cookie. */
  apiKeys?: string[];
  /**
   * Exact paths served without any credential, besides the sign-in steps and
   * everything outside the API: the CLI passes its health probes.
   */
  publicPaths?: string[];
};

// ── Decide (M4) ──
// `POST /api/dashboard/decide` and `GET /api/dashboard/decide/providers`: the dashboard's view of
// `NeuroLink.decide()` / `decisionLimits()`. Questions use the dashboard's flat shape (`question`,
// `options`, `levels`, `valueType`); the route maps them onto the SDK's `instructions` / `criteria` /
// `dtype`. Answers and limits mirror `DecisionAnswer` / `DecisionLimitsReading` field for field.

export type DashboardDecideQuestionType =
  | "boolean"
  | "choice"
  | "score"
  | "value";

/** `dtype` of a `value` question: what the extracted field is parsed as. Omitted means `string`. */
export type DashboardDecideValueType = "string" | "int" | "float";

export type DashboardDecideQuestion =
  | { type: "boolean"; question: string }
  | {
      type: "choice";
      question: string;
      /** Option names, at least two; each becomes a `criteria` key with no rubric. */
      options: string[];
      /** Adds an `unknown` option the model may pick; only providers listing `choice-unknown` accept it. */
      unknown?: boolean;
    }
  | {
      type: "score";
      question: string;
      /** Ordered level descriptions, at least two; the answer is a 0-based index into them. */
      levels: string[];
    }
  | { type: "value"; question: string; valueType?: DashboardDecideValueType };

/** `POST /api/dashboard/decide` body. */
export type DashboardDecideRequest = {
  /** Text, or JSON (object / array) the model judges. */
  state: unknown;
  questions: Record<string, DashboardDecideQuestion>;
  /** Decision provider id; the server default when omitted. */
  provider?: string;
  /** Overrides the provider's configured model for this call only. */
  model?: string;
};

export type DashboardDecideAnswer =
  | {
      type: "boolean";
      /** Probability the statement is true, 0–1. */
      probability: number;
    }
  | {
      type: "choice";
      /** The highest-probability option. */
      choice: string;
      /** Every option mapped to its probability (the distribution). */
      probabilities: Record<string, number>;
      /** Calibrated certainty, 0–1. */
      confidence: number;
      unknown?: boolean;
    }
  | {
      type: "score";
      /** Probability-weighted 0-based level index; lands between levels. */
      score: number;
      /** Level index (string key) → the level description. */
      legend: Record<string, string>;
      /** Level index (string key) → probability. */
      probabilities: Record<string, number>;
      confidence: number;
    }
  | {
      type: "value";
      /** A number for `int` / `float`, else a string; null when the model abstained. */
      value: string | number | null;
      confidence: number;
      unknown?: boolean;
    };

export type DashboardDecideUsage = {
  inputTokens: number;
  outputTokens: number;
};

/** What `decisionLimits()` reports for the provider and model a call used (`DecisionLimitsReading`). */
export type DashboardDecideLimits = {
  provider: string;
  model: string;
  maxStateTokens: number;
  /** Absent when the provider caps by tokens, not by question count. */
  maxQuestions?: number;
  /** Absent means `boolean`, `choice` and `score`. */
  questionTypes?: Array<DashboardDecideQuestionType | "choice-unknown">;
  maxScoreLevels?: number;
  maxChoiceOptions?: number;
  media?: {
    maxImages: number;
    video: boolean;
    maxRequestBytes: number;
    audio?: { maxSeconds: number };
  };
  /** True when NeuroLink refuses an over-limit request before any call; false when it only reports the ceiling. */
  enforcedLocally: boolean;
};

/** `POST /api/dashboard/decide` response: `DecisionResult` plus the limits reading for the model used. */
export type DashboardDecideResponse = {
  answers: Record<string, DashboardDecideAnswer>;
  provider: string;
  /** The resolved model id, not the alias sent. */
  model: string;
  /** Wall-clock round trip, measured on the server. */
  latencyMs: number;
  usage?: DashboardDecideUsage;
  /** Vendor request id, for support escalation. */
  requestId?: string;
  /** Server-side time behind the provider's edge. */
  upstreamMs?: number;
  limits?: DashboardDecideLimits;
};

// ── Traces (M5) ──
// Read-only projections of NeuroLink's telemetry for the dashboard's Usage & traces surface:
// `neurolink.getTraces()` (`TraceView`) and `getSpans()` (`SpanData`) flattened to JSON the browser can
// render, with `SpanType` strings kept verbatim and `SpanStatus` numbers named. Import-free by design.

/** NeuroLink `SpanType` values as they appear on the wire (`SpanData.type`). */
export type DashboardSpanType =
  | "agent.run"
  | "workflow"
  | "workflow.step"
  | "tool.call"
  | "model.generation"
  | "model.decision"
  | "embedding"
  | "retrieval"
  | "memory"
  | "context.compaction"
  | "rag"
  | "evaluation"
  | "mcp.transport"
  | "media.generation"
  | "ppt.generation"
  | "tts"
  | "stt"
  | "server.request"
  | "custom";

/** `SpanStatus` by name: `UNSET`/`WARNING` collapse to `unset`, `OK` and `ERROR` keep their meaning. */
export type DashboardSpanStatus = "ok" | "error" | "unset";

/** `TraceView.status`: a trace with any errored span is `error`. */
export type DashboardTraceStatus = "ok" | "error";

/** A span attribute as the server serialises it: JSON scalars, or the JSON text of anything nested. */
export type DashboardSpanAttributeValue = string | number | boolean | null;

/**
 * One span of a trace. `startOffsetMs` is relative to the trace's `startedAt`, so a waterfall needs
 * no clock arithmetic in the browser. Attributes follow NeuroLink's `ATTR` table — `ai.provider`,
 * `ai.model`, `ai.tokens.input`, `ai.tokens.output`, `ai.cost.total`, `gen_ai.*`, `decision.site`,
 * `gen_ai.tool.name`, `mcp.server_id` — with secrets already redacted by the span sanitizer.
 */
export type DashboardSpan = {
  spanId: string;
  parentId?: string;
  name: string;
  type: DashboardSpanType;
  startOffsetMs: number;
  durationMs: number;
  status: DashboardSpanStatus;
  /** The span's status message; for an error, what went wrong. */
  statusMessage?: string;
  attributes: Record<string, DashboardSpanAttributeValue>;
};

/** One row of `GET /api/dashboard/traces`: a `TraceView` without its spans. */
export type DashboardTraceSummary = {
  traceId: string;
  /** ISO timestamp of the root span's start. */
  startedAt: string;
  /** `TraceView.totalDurationMs`. */
  durationMs: number;
  /** The root span's name, e.g. `neurolink.generate`, `neurolink.decide`, `agent.run`. */
  rootName: string;
  /** `ai.provider` of the trace's model span, when it has one. */
  provider?: string;
  /** `ai.model` of the trace's model span, when it has one. */
  model?: string;
  status: DashboardTraceStatus;
  spanCount: number;
  /** Summed over the trace's `model.generation` / `model.decision` spans; absent when none recorded them. */
  tokensIn?: number;
  tokensOut?: number;
  costUsd?: number;
  /** `decision.site` of a decision trace (`routing`, `toolRouting`, `contextRelevance`, `summaryGate`, `ragPlan`). */
  site?: string;
};

/** `GET /api/dashboard/traces/:traceId` — the summary plus every span, root first, in start order. */
export type DashboardTraceDetail = DashboardTraceSummary & {
  spans: DashboardSpan[];
};

/** Query string of `GET /api/dashboard/traces`. */
export type DashboardTracesQuery = {
  /** Newest-first cap; the server's default is 50. */
  limit?: number;
  /** Keep traces whose model span ran on this provider id. */
  provider?: string;
  status?: DashboardTraceStatus;
};

/** `GET /api/dashboard/traces` */
export type DashboardTracesResponse = {
  traces: DashboardTraceSummary[];
  /** Traces the server holds before `limit` and filters. */
  total: number;
  /** When the server keeps no spans (telemetry off, or the in-memory aggregator disabled), says why. */
  note?: string;
};

// ── Voice (M3) ──
// Wire shapes the dashboard's Voice surface reads and writes. Import-free on
// purpose (this file is the dashboard's single type source); each one mirrors
// a server type named in its comment, so a change there must be reflected here.

/** Where an STT engine runs: on the NeuroLink server, or as the Whistle WASM worker inside the page. */
export type DashboardVoiceEngineSource = "server" | "browser";

/**
 * One engine the Voice surface can offer. Server rows mirror
 * `ServerTranscribeCapabilities["providers"][number]` (`GET /api/agent/transcribe/providers`);
 * the one browser row is the in-page Whistle worker and never reaches the server.
 */
export type DashboardVoiceEngineInfo = {
  /** Provider name as a request's `provider` field takes it (`whistle`, `deepgram`, …); `browser-whistle` for the in-page engine. */
  id: string;
  name: string;
  source: DashboardVoiceEngineSource;
  /** `builtin` ships with NeuroLink, `endpoint` comes from `NEUROLINK_STT_ENDPOINTS`, `registered` was added at runtime. */
  kind: "builtin" | "endpoint" | "registered";
  model?: string;
  /** The server sends a request without a provider here. */
  isDefault: boolean;
  /** The endpoint takes a language prior between utterances (`languagePrior`) or answers a batch probe (`languageProbe`). */
  languagePrior?: boolean;
  languageProbe?: boolean;
};

/** Mirrors `ServerTranscribeCapabilities` — what the server can transcribe with and which models correct. */
export type DashboardVoiceCapabilities = {
  default: string;
  providers: DashboardVoiceEngineInfo[];
  correction: {
    /** The decision model guarding dictionary candidates; `null` means the dictionary is applied as is. */
    decision: { provider: string; model: string } | null;
    rewrite: { provider: string | null; model: string | null };
  };
};

/** Mirrors `STTDictionaryEntry`. */
export type DashboardTranscribeDictionaryEntry = {
  term: string;
  heardAs?: string[];
  meaning?: string;
};

/** Mirrors `STTFormatOptions` (`correction.format`): dictation written for a destination. */
export type DashboardTranscribeFormatOptions = {
  target: "prose" | "notes" | "email" | "chat" | "code" | "terminal";
  app?: string;
  commands?: boolean;
  smart?: boolean;
};

/** Mirrors `STTCorrectionOptions`, the fields the UI sets. */
export type DashboardTranscribeCorrectionOptions = {
  enabled?: boolean;
  /** Add punctuation and capitalization in the rewrite. Default true. */
  punctuate?: boolean;
  /** `"auto"` rewrites only when there is something to do; `false` keeps dictionary-only correction. */
  rewrite?: false | "auto";
  transliterate?: "latin" | "native";
  cleanup?: "verbatim" | "clean" | "meeting";
  context?: string;
  format?: DashboardTranscribeFormatOptions;
};

/** Mirrors `STTFallbackOptions`. */
export type DashboardTranscribeFallback = {
  provider: string;
  model?: string;
  when?: Array<"unsure" | "empty" | "error">;
};

/**
 * Mirrors `ServerTranscribeStreamConfig` plus the stream's `mode`: the JSON a
 * client sends as the WebSocket's first text frame, and the body of
 * `POST /api/agent/transcribe` minus the audio.
 */
export type DashboardTranscribeStreamConfig = {
  mode?: "live" | "file";
  provider?: string;
  model?: string;
  language?: string;
  prompt?: string;
  dictionary?: DashboardTranscribeDictionaryEntry[];
  correction?: DashboardTranscribeCorrectionOptions;
  fallback?: DashboardTranscribeFallback;
  routing?: { probe?: boolean };
  chunking?: "engine" | "utterances";
  output?: { languages: string[] };
  diarization?: boolean;
  wordTimestamps?: boolean;
  /** Live tuning: the PCM rate, and the silence that ends an utterance. */
  streaming?: { sampleRate?: number; endSilenceMs?: number };
};

/** Mirrors `STTDecisionRecord`: the decision model's verdict on one dictionary candidate. */
export type DashboardTranscribeDecision = {
  heard: string;
  term: string;
  choice: "term" | "literal";
  /** Probability of the chosen reading, when the guard ran. */
  probability?: number;
  confidence?: number;
  /** Why no decision was made ("decision model unavailable", "guard off", …). */
  note?: string;
};

/** Mirrors `TranscribeTimings`. */
export type DashboardTranscribeTimings = {
  transcribeMs?: number;
  secondOpinionMs?: number;
  decideMs?: number;
  rewriteMs?: number;
  correctionMs?: number;
  outputMs?: number;
  totalMs?: number;
};

/** Mirrors `TranscriptionSegment` (the fields a transcript list renders). */
export type DashboardTranscribeSegment = {
  text: string;
  start?: number;
  end?: number;
  startTime?: number;
  endTime?: number;
  speaker?: string;
  language?: string;
};

/** Mirrors `STTOutputRendering`: the utterance in one output language. */
export type DashboardTranscribeOutput = {
  language: string;
  text: string;
  status: string;
  ms?: number;
  reason?: string;
};

/**
 * Mirrors `TranscribeResult` as `POST /api/agent/transcribe` returns it in the
 * `{ data }` envelope — a whole recording, with what the layers did to it.
 */
export type DashboardTranscribeFileResult = {
  text: string;
  /** Engine text before any correction. */
  raw: string;
  /** Present when the correction changed the text; `text` then holds the corrected version. */
  corrected?: string;
  language?: string;
  languageDetected?: boolean;
  duration?: number;
  segments?: DashboardTranscribeSegment[];
  decisions?: DashboardTranscribeDecision[];
  engine: {
    provider: string;
    model?: string;
    fallbackUsed?: boolean;
    secondOpinion?: string;
  };
  timings: DashboardTranscribeTimings;
  /** Human-readable trail ("dictionary 2/2", "rewrite timed out · kept text"). */
  steps: string[];
  outputs?: Record<string, DashboardTranscribeOutput>;
};

/**
 * Mirrors `TranscribeStreamEvent` (one JSON text frame each on
 * `/v1/audio/transcriptions/stream`) plus the `error` frame the socket handler
 * sends before closing with 1008/1011/1013.
 */
export type DashboardTranscribeStreamEvent =
  | {
      type: "interim";
      utterance: number;
      text: string;
      committed: string;
      tail: string;
      seconds: number;
      latencyMs: number;
      engine: string;
    }
  | {
      type: "language";
      utterance: number;
      language: string;
      detected: boolean;
      scores?: Array<{ language: string; score: number }>;
    }
  | {
      type: "final";
      utterance: number;
      text: string;
      segment: DashboardTranscribeSegment;
      language?: string;
      languageDetected?: boolean;
      engine: string;
      fallbackUsed?: boolean;
      seconds: number;
      vad?: string;
      speechSeconds?: number;
      alternative?: { engine: string; text: string };
    }
  | { type: "correcting"; utterance: number; text: string }
  | {
      type: "corrected";
      utterance: number;
      raw: string;
      text: string;
      decisions: DashboardTranscribeDecision[];
      steps: string[];
      timings: DashboardTranscribeTimings;
    }
  | {
      type: "output";
      utterance: number;
      language: string;
      text: string;
      status: string;
      basedOn: "final" | "corrected";
      ms: number;
      reason?: string;
    }
  | {
      type: "silence";
      utterance: number;
      seconds: number;
      vad?: string;
      speechSeconds?: number;
    }
  | { type: "error"; message: string; recoverable: boolean };

/** A voice the Speak tab can use: the server's TTS (`GET /v1/audio/voices`) or the browser's `speechSynthesis`. */
export type DashboardTtsVoice = {
  id: string;
  name: string;
  source: "server" | "browser";
  lang?: string;
};

/** Mirrors the OpenAI-compatible `POST /v1/audio/speech` body the server's TTS route takes. */
export type DashboardTtsRequest = {
  input: string;
  voice: string;
  model?: string;
  response_format?: "wav" | "mp3";
};

// ── Knowledge (M5) ──
// `/api/dashboard/knowledge/collections[/:id]`, `POST /:id/documents` and `POST /:id/query`: per-user RAG
// collections over the bundled pglite vector store. Field names mirror the SDK's `RAGConfig` /
// `RAGPipelineConfig` / `IngestOptions` / `QueryOptions` / `RAGResponse` (types/rag.ts); a collection is
// what `generate({ rag: { files, strategy, chunkSize, chunkOverlap, topK } })` builds, kept server-side so
// Chat and Agents attach it by id as a `search_knowledge_base` tool.

/** Mirrors `ChunkingStrategy` (types/rag.ts) — the ten registered chunkers. */
export type DashboardKnowledgeStrategy =
  | "character"
  | "recursive"
  | "sentence"
  | "token"
  | "markdown"
  | "html"
  | "json"
  | "latex"
  | "semantic"
  | "semantic-markdown";

/** Mirrors `RerankerType` (types/rag.ts). */
export type DashboardKnowledgeRerankerType =
  | "simple"
  | "llm"
  | "batch"
  | "cross-encoder"
  | "cohere";

/** `POST /api/dashboard/knowledge/collections` body — the `RAGConfig` fields a collection is built with. */
export type DashboardKnowledgeCollectionInput = {
  name: string;
  description?: string;
  /** `RAGConfig.strategy`; the server default is `recursive`. */
  strategy: DashboardKnowledgeStrategy;
  /** `RAGConfig.chunkSize`, in characters (tokens for `token`); SDK default 1000. */
  chunkSize: number;
  /** `RAGConfig.chunkOverlap`, in characters; SDK default 200. */
  chunkOverlap: number;
  /** `RAGConfig.embeddingProvider` / `embeddingModel`; the server's default embedding model when omitted. */
  embeddingProvider?: string;
  embeddingModel?: string;
};

export type DashboardKnowledgeDocumentStatus = "indexing" | "ready" | "failed";

/** One ingested file; `chunks` is what the chunker produced for it. */
export type DashboardKnowledgeDocument = {
  id: string;
  name: string;
  mimeType: string;
  /** Bytes as uploaded. */
  size: number;
  chunks: number;
  status: DashboardKnowledgeDocumentStatus;
  /** Why ingestion failed, when it did. */
  error?: string;
  uploadedAt: string;
};

/** A row of `GET /api/dashboard/knowledge/collections`. */
export type DashboardKnowledgeCollection = DashboardKnowledgeCollectionInput & {
  id: string;
  userId: string;
  /** `RAGPipelineConfig.indexName` — the pgvector index backing this collection. */
  indexName: string;
  documents: number;
  chunks: number;
  createdAt: string;
  updatedAt: string;
};

/** `GET /api/dashboard/knowledge/collections/:id` — the row plus its documents. */
export type DashboardKnowledgeCollectionDetail =
  DashboardKnowledgeCollection & {
    documentList: DashboardKnowledgeDocument[];
  };

/**
 * One file of `POST /api/dashboard/knowledge/collections/:id/documents`, read in the browser: text
 * documents as `text`, binaries (PDF) as `base64`. The route takes JSON rather than multipart so every
 * dashboard call shares the one envelope and the dev mock can serve it.
 */
export type DashboardKnowledgeUploadFile = {
  name: string;
  mimeType: string;
  size: number;
  encoding: "text" | "base64";
  content: string;
};

/** `POST /api/dashboard/knowledge/collections/:id/documents` body — files plus `IngestOptions` overrides. */
export type DashboardKnowledgeUploadRequest = {
  files: DashboardKnowledgeUploadFile[];
  /** `IngestOptions.strategy` / `chunkSize` / `chunkOverlap`; the collection's own when omitted. */
  strategy?: DashboardKnowledgeStrategy;
  chunkSize?: number;
  chunkOverlap?: number;
};

/** `POST /api/dashboard/knowledge/collections/:id/query` body — `QueryOptions` without generation. */
export type DashboardKnowledgeQueryRequest = {
  query: string;
  /** `QueryOptions.topK`; SDK default 5. */
  topK?: number;
  /** `QueryOptions.hybrid` — vector + BM25 with reciprocal rank fusion. */
  hybrid?: boolean;
  /** `QueryOptions.rerank`, with the collection's reranker. */
  rerank?: boolean;
  /** `QueryOptions.graph` — Graph RAG expansion. */
  graph?: boolean;
};

/** One retrieved chunk: `RAGResponse.sources[n]` joined with its `ChunkMetadata`. */
export type DashboardKnowledgeChunkHit = {
  id: string;
  text: string;
  /** Similarity in 0–1 as the store reports it (cosine, or the fused/reranked score). */
  score: number;
  documentId: string;
  /** `ChunkMetadata.source` — the file name. */
  source?: string;
  chunkIndex: number;
  /** `ChunkMetadata.header` for markdown/html chunks. */
  header?: string;
};

/** `RAGResponse` for a retrieval-only query (`generate: false`), with `metadata` flattened. */
export type DashboardKnowledgeQueryResponse = {
  hits: DashboardKnowledgeChunkHit[];
  /** `metadata.queryTime` in milliseconds. */
  queryTime: number;
  /** `metadata.retrievalMethod`: `vector`, `hybrid` or `graph`. */
  retrievalMethod: string;
  chunksRetrieved: number;
  reranked: boolean;
};

// ── Decide failures (M4) ──

/**
 * How `POST /api/dashboard/decide` answers a `decide()` that threw: the error
 * code, the classified first line of the provider's message (never a stack),
 * and the structured `DecisionError` detail (`kind`, `status`, `retryable`,
 * `requestId`) when the provider attached one.
 */
export type DashboardDecideFailure = {
  code: DashboardApiErrorCode;
  message: string;
  details?: Record<string, unknown>;
};

// ── Media (M5) ──
// `POST /api/dashboard/media/:mode` starts a generation job, `GET /api/dashboard/media/jobs[/:id]` reports
// it (queued → running → done | failed) and `GET /api/dashboard/media/providers` lists the handlers the
// media catalog knows per mode (`MediaHandlerDescriptor`, factories/mediaHandlerCatalog.ts, plus
// `ImageGenProvider`). Option objects mirror the SDK field for field: `ImageGenOptions` (types/imageGen.ts),
// `VideoOutputOptions` (types/multimodal.ts), `MusicOptions` (types/music.ts), `AvatarOptions`
// (types/avatar.ts) and `PPTOutputOptions` (types/ppt.ts) — the `output.mode` / `output.<mode>` of
// `generate()` for video, ppt, avatar and music, and `ImageGenService.generate()` for images.

export type DashboardMediaMode = "image" | "video" | "music" | "avatar" | "ppt";

export type DashboardMediaJobStatus = "queued" | "running" | "done" | "failed";

/** One handler of the media catalog, or an image-gen provider, with whether this server can use it. */
export type DashboardMediaProviderInfo = {
  id: string;
  name: string;
  kind: DashboardMediaMode;
  configured: boolean;
  /** The handler `generate()` picks when `provider` is omitted. */
  isDefault: boolean;
  models?: string[];
};

/** A file the browser read for the request: the input image of video/avatar, or narration audio. */
export type DashboardMediaInputFile = {
  name: string;
  mimeType: string;
  size: number;
  base64: string;
};

/** Mirrors `ImageGenOptions` minus the binary reference inputs. */
export type DashboardMediaImageOptions = {
  provider?: string;
  model?: string;
  negativePrompt?: string;
  aspectRatio?: "1:1" | "16:9" | "9:16" | "4:3" | "3:4" | "3:2" | "2:3";
  style?:
    | "realistic"
    | "photorealistic"
    | "artistic"
    | "cartoon"
    | "anime"
    | "watercolor"
    | "oil-painting"
    | "sketch"
    | "digital-art"
    | "3d-render";
  /** 1–4; the SDK default is 1. */
  numberOfImages?: number;
  /** 0–1. */
  temperature?: number;
};

/** Mirrors `VideoOutputOptions`; `image` is the required input frame (`VideoGenerateOptions.image`). */
export type DashboardMediaVideoOptions = {
  provider?: string;
  model?: string;
  resolution?: "720p" | "1080p";
  /** Seconds: Vertex Veo 4 / 6 / 8, Kling and Runway 5 / 10. */
  length?: number;
  aspectRatio?: "9:16" | "16:9" | "1:1";
  audio?: boolean;
  image?: DashboardMediaInputFile;
};

/** Mirrors `MusicOptions` minus the prompt (carried on the request) and the reference audio. */
export type DashboardMediaMusicOptions = {
  provider?: string;
  duration?: number;
  format?: "mp3" | "wav" | "flac" | "ogg";
  genre?: string;
  mood?: string;
  tempo?: number;
};

/** Mirrors `AvatarOptions`: a portrait plus narration as text (TTS first) or uploaded audio. */
export type DashboardMediaAvatarOptions = {
  provider?: string;
  image?: DashboardMediaInputFile;
  audio?: DashboardMediaInputFile;
  ttsProvider?: string;
  voice?: string;
  quality?: "standard" | "hd";
  format?: "mp4" | "webm" | "mov";
};

/** Mirrors `PPTOutputOptions`; `provider` / `model` are the text model that writes the slides. */
export type DashboardMediaPptOptions = {
  provider?: string;
  model?: string;
  /** 5–50. */
  pages: number;
  theme?: "modern" | "corporate" | "creative" | "minimal" | "dark";
  audience?: "business" | "students" | "technical" | "general";
  tone?: "professional" | "casual" | "educational" | "persuasive";
  generateAIImages?: boolean;
  aspectRatio?: "16:9" | "4:3";
};

/** `POST /api/dashboard/media/:mode` body — the prompt (narration text for avatar) and the mode's options. */
export type DashboardMediaRequest =
  | { mode: "image"; prompt: string; options: DashboardMediaImageOptions }
  | { mode: "video"; prompt: string; options: DashboardMediaVideoOptions }
  | { mode: "music"; prompt: string; options: DashboardMediaMusicOptions }
  | { mode: "avatar"; prompt: string; options: DashboardMediaAvatarOptions }
  | { mode: "ppt"; prompt: string; options: DashboardMediaPptOptions };

/**
 * What a finished job produced, one shape for every mode: `url` is a same-origin download / stream
 * path or a data URL. `ImageGenResult.base64 + mimeType`, `VideoGenerationResult.data + metadata`,
 * `MusicResult` / `AvatarResult` `buffer + format + duration`, `PPTGenerationResult.filePath + totalSlides`.
 */
export type DashboardMediaResult = {
  url: string;
  mimeType: string;
  fileName: string;
  size?: number;
  width?: number;
  height?: number;
  /** Seconds, for video, music and avatar. */
  duration?: number;
  /** `PPTGenerationResult.totalSlides`. */
  slides?: number;
  /** `PPTGenerationResult.metadata` — what the model chose when the request said "AI will decide". */
  metadata?: Record<string, string | number | boolean>;
};

/** A generation job as `GET /api/dashboard/media/jobs/:id` reports it. */
export type DashboardMediaJob = {
  id: string;
  userId: string;
  mode: DashboardMediaMode;
  prompt: string;
  options:
    | DashboardMediaImageOptions
    | DashboardMediaVideoOptions
    | DashboardMediaMusicOptions
    | DashboardMediaAvatarOptions
    | DashboardMediaPptOptions;
  status: DashboardMediaJobStatus;
  /** 0–100 while running, when the handler reports progress. */
  progress?: number;
  /** The handler / model that ran, once known. */
  provider?: string;
  model?: string;
  createdAt: string;
  startedAt?: string;
  finishedAt?: string;
  /** `metadata.latency` / `generationTimeMs`. */
  latencyMs?: number;
  /** Why it failed, in the SDK's words. */
  error?: string;
  result?: DashboardMediaResult;
};

// ── Text-to-speech (Voice: Speak) ──
// `GET /v1/audio/voices` and `POST /v1/audio/speech`, served by the dashboard
// route group over the SDK's `TTSProcessor` handlers. The Speak tab reads
// `voices[].id` / `name` and sends `{ input, voice, response_format }`
// (`DashboardTtsRequest` above); the server also takes `format`, `provider`,
// `model` and `speed`. There is no TTS pricing table in the SDK, so a speech
// request is recorded on the ledger at a cost of zero.

/** One shipped TTS handler, as the server knows it: its catalog id, label and the variables that configure it. */
export type DashboardTtsProviderSpec = {
  id: string;
  label: string;
  /** Other names the catalog accepts for it (`elevenlabs-tts`, `vertex`). */
  aliases: readonly string[];
  /** Environment variables the handler reads for its credentials, in the order a message names them. */
  envVars: readonly string[];
  /**
   * Whether a stored own key can drive it. Google's handler takes a
   * service-account file (`GOOGLE_APPLICATION_CREDENTIALS`), not an API key,
   * so it cannot.
   */
  ownKeyCapable: boolean;
  /** The `extra` field of a stored own key a handler needs besides the key (`region` for Azure). */
  ownKeyExtraField?: string;
};

/** `GET /v1/audio/voices` → `providers[]`: every shipped TTS handler, in catalog order. */
export type DashboardTtsProviderInfo = {
  id: string;
  label: string;
  /** The server's environment, or the user's own stored key, configures it. */
  configured: boolean;
  /** The provider a speech request without `provider` runs on: the first configured one. */
  default: boolean;
  /** The signed-in user stored their own key for it. */
  ownKey: boolean;
  envVars: string[];
};

/** `GET /v1/audio/voices` → `voices[]`: one voice of one configured provider. */
export type DashboardTtsServerVoice = {
  /** The provider's own voice identifier; what `POST /v1/audio/speech` takes as `voice`. */
  id: string;
  name: string;
  provider: string;
  /** Primary BCP-47 language code when the provider reports one. */
  language?: string;
  gender?: "male" | "female" | "neutral";
  /** A sample clip URL when the provider offers one. */
  preview?: string;
};

export type DashboardTtsVoicesResponse = {
  providers: DashboardTtsProviderInfo[];
  voices: DashboardTtsServerVoice[];
  /** Why the list is shorter than expected: nothing configured, or a provider that could not be listed. */
  note?: string;
};

/** The audio containers `POST /v1/audio/speech` serves. */
export type DashboardTtsSpeechFormat = "mp3" | "wav" | "opus";

/**
 * `POST /v1/audio/speech` body. `response_format` is the OpenAI-compatible
 * spelling the Speak tab sends; `format` is the SDK's. When both are present
 * `format` wins. `provider` defaults to the first configured TTS provider.
 */
export type DashboardTtsSpeechRequest = {
  input: string;
  voice: string;
  provider?: string;
  model?: string;
  format?: DashboardTtsSpeechFormat;
  response_format?: DashboardTtsSpeechFormat;
  /** Speaking rate, 0.25–4.0; a provider that cannot honour it ignores it. */
  speed?: number;
};

/** The bytes a speech request answers with, and how to label them. */
export type DashboardTtsSpeechOutput = {
  bytes: Uint8Array;
  contentType: string;
  format: DashboardTtsSpeechFormat;
  /** The provider's own format label (`pcm16` wrapped into `wav`, say), for the response header. */
  providerFormat: string;
};

/** How a TTS route answers a handler that threw: the error code and a bounded first line, never a stack. */
export type DashboardTtsFailure = {
  code: DashboardApiErrorCode;
  message: string;
  details?: Record<string, unknown>;
};

// ── Workflows (M5) ──
// `GET /api/dashboard/workflows/kinds` and `POST /api/dashboard/workflows/:kind/run`: the dashboard's five
// kinds are shapes of one SDK `WorkflowConfig` (types/workflow.ts) — ensemble / consensus / judge are
// `type: "ensemble"` with one or several judges, fallback is `type: "chain"` with one model per tier
// (`modelGroups`, sequential), adaptive is `type: "adaptive"` with tiers that all run. The route builds
// the config and calls `runWorkflow()` (workflow/core/workflowRunner.ts), which is what
// `generate({ workflowConfig })` does. Candidates mirror `WorkflowModelConfig`, judges `JudgeConfig`,
// results `WorkflowResult` / `EnsembleResponse` / `JudgeScores`.

export type DashboardWorkflowKind =
  | "ensemble"
  | "consensus"
  | "fallback"
  | "judge"
  | "adaptive";

/** A row of `GET /api/dashboard/workflows/kinds`. */
export type DashboardWorkflowKindInfo = {
  id: DashboardWorkflowKind;
  name: string;
  /** The `WorkflowConfig.type` the kind compiles to. */
  sdkType: "ensemble" | "chain" | "adaptive";
  /** One paragraph, from docs/features/workflow-engine.md. */
  description: string;
  /** How many candidate models the kind needs. */
  minModels: number;
  /** `single`: one judge; `multi`: two or more; `none`: first success wins (fallback). */
  judges: "none" | "single" | "multi";
  /** Prebuilt registry ids of this shape, e.g. `consensus-3`, `fast-fallback`. */
  prebuilt: string[];
};

/** Mirrors `WorkflowModelConfig` — one candidate model. */
export type DashboardWorkflowCandidate = {
  provider: string;
  model: string;
  label?: string;
  temperature?: number;
  /** Weighted voting, 0–1. */
  weight?: number;
  timeout?: number;
};

/** Mirrors `JudgeConfig` minus the fixed 0–100 `scoreScale` and the prompt overrides. */
export type DashboardWorkflowJudge = {
  provider: string;
  model: string;
  /** Default: accuracy, clarity, completeness. */
  criteria?: string[];
  outputFormat?: "scores" | "ranking" | "best" | "detailed";
  /** Hide provider names from the judge. */
  blindEvaluation?: boolean;
};

/** `POST /api/dashboard/workflows/:kind/run` body. */
export type DashboardWorkflowRunRequest = {
  kind: DashboardWorkflowKind;
  prompt: string;
  /** `WorkflowConfig.defaultSystemPrompt`. */
  systemPrompt?: string;
  /** In order: tiers for fallback / adaptive, parallel peers otherwise. */
  candidates: DashboardWorkflowCandidate[];
  /** One for ensemble / consensus / adaptive; two or more for judge; none for fallback. */
  judges?: DashboardWorkflowJudge[];
  /** `RunWorkflowOptions.timeout`, ms. */
  timeout?: number;
};

/** Mirrors `EnsembleResponse`, keyed the way the judge keys it (`response-0`, `response-1`, …). */
export type DashboardWorkflowCandidateResult = {
  id: string;
  provider: string;
  model: string;
  label?: string;
  /** The tier (`ModelGroup.id`) that ran it, for fallback / adaptive. */
  tier?: string;
  content: string;
  responseTime: number;
  status: "success" | "failure" | "timeout" | "partial";
  error?: string;
  usage?: { inputTokens: number; outputTokens: number; totalTokens: number };
  /** The judge's (or the averaged) score, 0–100, when a judge ran. */
  score?: number;
  selected: boolean;
};

/** Mirrors `JudgeScores`. */
export type DashboardWorkflowJudgeResult = {
  judgeProvider: string;
  judgeModel: string;
  scores: Record<string, number>;
  ranking?: string[];
  bestResponse?: string;
  criteria: string[];
  reasoning?: string;
  confidenceInJudgment?: number;
  judgeTime: number;
};

/** Mirrors `WorkflowResult`, with the candidates and judges flattened for display. */
export type DashboardWorkflowRunResponse = {
  workflowId: string;
  workflowName: string;
  kind: DashboardWorkflowKind;
  sdkType: "ensemble" | "chain" | "adaptive";
  /** The chosen output (`WorkflowResult.content`). */
  content: string;
  /** Id of the chosen candidate. */
  selected: string;
  /** `WorkflowResult.score` (0–100) and `reasoning`. */
  score: number;
  reasoning: string;
  /** 0–1. */
  confidence: number;
  /** Agreement across judges (`MultiJudgeScores.consensusLevel`), 0–1, when several judged. */
  consensus?: number;
  candidates: DashboardWorkflowCandidateResult[];
  judges: DashboardWorkflowJudgeResult[];
  timings: { totalTime: number; ensembleTime: number; judgeTime?: number };
  usage?: {
    totalInputTokens: number;
    totalOutputTokens: number;
    totalTokens: number;
  };
  /** USD, `WorkflowResult.cost`. */
  cost?: number;
  /** The `WorkflowConfig` the route built, for Developer mode and "show as code". */
  config: Record<string, unknown>;
  timestamp: string;
};

// ── Evaluate (M5) ──
// `GET /api/dashboard/evaluate/scorers`, `GET /api/dashboard/evaluate/presets` and `POST /api/dashboard/evaluate`:
// the dashboard's view of `NeuroLink.evaluate()` / `getAvailableScorers()` / `getEvaluationPresets()`.
// Scorers mirror `ScorerMetadata`, presets `PipelineConfig` (evaluation/pipeline/presets.ts), the request
// `ScorerInput` plus `evaluate()`'s options, and the answer `PipelineResult` / `ScoreResult` (types/scorer.ts).

/** The `ScorerInput` fields a scorer reads. */
export type DashboardEvaluateInputField =
  | "query"
  | "response"
  | "context"
  | "groundTruth"
  | "custom";

/** Mirrors `ScorerMetadata` — one row of `getAvailableScorers()`. */
export type DashboardEvaluateScorerInfo = {
  id: string;
  name: string;
  description: string;
  /** `llm` scorers call a judge model and cost tokens; `rule` scorers run locally. */
  type: "llm" | "rule" | "hybrid";
  category:
    | "accuracy"
    | "relevancy"
    | "safety"
    | "quality"
    | "faithfulness"
    | "custom";
  version?: string;
  requiredInputs: DashboardEvaluateInputField[];
  optionalInputs: DashboardEvaluateInputField[];
  /** `defaultConfig.threshold`, 0–1. */
  defaultThreshold?: number;
};

/** Mirrors a preset `PipelineConfig` — one of `getEvaluationPresets()`. */
export type DashboardEvaluatePresetInfo = {
  id: string;
  description: string;
  scorers: Array<{ id: string; weight?: number; threshold?: number }>;
  aggregation: "average" | "weighted" | "minimum" | "maximum" | "custom";
  passThreshold?: number;
  executionMode?: "parallel" | "sequential";
};

/** `POST /api/dashboard/evaluate` body — `ScorerInput` plus `evaluate()`'s options; a preset or scorer ids. */
export type DashboardEvaluateRequest = {
  /** `ScorerInput.query`. */
  query: string;
  /** `ScorerInput.response`. */
  response: string;
  /** `ScorerInput.context` — retrieved passages, one string each. */
  context?: string[];
  /** `ScorerInput.groundTruth`. */
  groundTruth?: string;
  /** `evaluate(input, { pipeline })`. */
  preset?: string;
  /** `evaluate(input, { scorers })` — used when `preset` is absent. */
  scorers?: string[];
  /** `evaluate(input, { passThreshold })`, 0–1. */
  passThreshold?: number;
  executionMode?: "parallel" | "sequential";
  /** The judge model for `llm` scorers (`LLMScorerConfig.provider` / `model`); the server default when omitted. */
  judgeProvider?: string;
  judgeModel?: string;
};

/** Mirrors `ScoreResult`. */
export type DashboardEvaluateScore = {
  scorerId: string;
  scorerName: string;
  type: "llm" | "rule" | "hybrid";
  /** Raw score on `scale`. */
  score: number;
  /** 0–1. */
  normalizedScore: number;
  scale: { min: number; max: number; precision: number };
  reasoning: string;
  passed: boolean;
  threshold: number;
  /** 0–1, `llm` scorers only. */
  confidence?: number;
  computeTime: number;
  /** Set when the scorer could not run (a missing required input, a judge failure). */
  error?: string;
};

/** Mirrors `PipelineResult`. */
export type DashboardEvaluateResponse = {
  scores: DashboardEvaluateScore[];
  /** 0–1, by `aggregationMethod`. */
  overallScore: number;
  aggregationMethod: "average" | "weighted" | "minimum" | "maximum" | "custom";
  passed: boolean;
  passThreshold: number;
  totalComputeTime: number;
  timestamp: number;
  pipeline: {
    name?: string;
    description?: string;
    executionMode?: "parallel" | "sequential";
  };
  /** `PipelineResult.errors`. */
  errors: Array<{ scorerId: string; error: string }>;
  skippedScorers: string[];
  /** The judge the `llm` scorers used, when any ran. */
  judge?: { provider: string; model: string };
  usage?: { inputTokens: number; outputTokens: number };
  correlationId?: string;
};

// ── Budgets (operator-set) ──

/** Where a user's daily limit comes from. */
export type DashboardBudgetLimitSource = "none" | "default" | "user";

/** A per-user budget an operator set: no limit at all, or a daily limit in USD. */
export type DashboardUserBudgetOverride =
  | { mode: "none" }
  | { mode: "limit"; dailyUsd: number };

/** `PUT /api/dashboard/admin/users/:id/budget`: back to the default, no limit, or a daily limit. */
export type DashboardAdminBudgetInput =
  | { mode: "default" }
  | { mode: "none" }
  | { mode: "limit"; dailyUsd: number };

// ── App sign-in (OAuth 2.0 for native apps: RFC 8252 loopback redirect + PKCE S256) ──

/** A client id that may sign in through `/api/auth/app/*`, and the name the consent page shows. */
export type DashboardAppClient = {
  id: string;
  name: string;
};

/** What `GET /api/auth/app/authorize` was asked for, once validated. */
export type DashboardAppAuthorizeRequest = {
  clientId: string;
  clientName: string;
  redirectUri: string;
  codeChallenge: string;
  state?: string;
  /** Optional, shown in the Signed-in apps list (≤100 characters). */
  deviceName?: string;
};

/** Why an authorize request was refused before any redirect (an unusable client or redirect URI). */
export type DashboardAppAuthorizeRefusal = {
  /** `true` when the refusal may be sent back to the redirect URI (RFC 6749 §4.1.2.1). */
  redirectable: boolean;
  error: "invalid_request" | "unauthorized_client" | "access_denied";
  description: string;
};

/** RFC 6749 §5.2 error codes the token endpoint answers with. */
export type DashboardAppTokenErrorCode =
  | "invalid_request"
  | "invalid_client"
  | "invalid_grant"
  | "unsupported_grant_type"
  | "access_denied";

/** A refusal of the token endpoint, with the HTTP status it is sent with. */
export type DashboardAppTokenError = {
  error: DashboardAppTokenErrorCode;
  errorDescription: string;
  status: 400 | 401 | 403;
};

/** `POST /api/auth/app/token` success body (RFC 6749 §5.1, plus the user). */
export type DashboardAppTokenResponse = {
  access_token: string;
  token_type: "Bearer";
  /** Seconds until the access token expires (3600). */
  expires_in: number;
  refresh_token: string;
  /** Seconds until the refresh token expires (60 days); a refresh returns a new one. */
  refresh_expires_in: number;
  user: { id: string; email: string; name: string };
};

/** The person and grant an app access token stands for, as the middleware resolves it. */
export type DashboardAppTokenIdentity = {
  user: DashboardUser;
  familyId: string;
  clientId: string;
};

/** One signed-in app (a token family), as the Settings list and the admin page show it. */
export type DashboardAppGrant = {
  id: string;
  clientId: string;
  clientName: string;
  deviceName?: string;
  createdAt: string;
  lastUsedAt: string;
  /** When the current refresh token expires, unless the app refreshes before then. */
  refreshExpiresAt: string;
};

/** `GET /api/auth/app/me` */
export type DashboardAppMe = {
  user: DashboardUser;
  /** The app and grant behind the access token; absent for a browser session. */
  client?: DashboardAppClient;
  grant?: DashboardAppGrant;
  budget: DashboardBudgetStatus;
};

/** An `app_codes` row. */
export type DashboardAppCodeRow = {
  client_id: string;
  redirect_uri: string;
  code_challenge: string;
  user_id: string;
  device_name: string | null;
  expired: boolean;
  family_id: string | null;
};

/** An `app_token_families` row joined with its user. */
export type DashboardAppFamilyRow = {
  id: string;
  user_id: string;
  client_id: string;
  device_name: string | null;
  created_at: string;
  last_used_at: string;
  revoked: boolean;
  refresh_expires_at: string | null;
};

/** What a token lookup returns: the token's own state and its family's. */
export type DashboardAppTokenLookupRow = {
  family_id: string;
  kind: "access" | "refresh";
  expired: boolean;
  rotated: boolean;
  client_id: string;
  user_id: string;
  revoked: boolean;
  last_used_age_s: number;
  email: string;
  name: string;
  hd: string | null;
  disabled: boolean | null;
  /** The token was presented before (access) or redeemed (refresh). */
  used: boolean;
  /** Seconds since a refresh token was rotated, `null` while it is not. */
  rotated_age_s: number | null;
  /** Replaced by a retried refresh before anyone used it; presenting it again revokes the family. */
  superseded: boolean;
};

/** What a housekeeping pass changed in the app sign-in tables. */
export type DashboardAppHousekeeping = {
  /** Older sign-ins of the same app on the same device, retired. */
  superseded: number;
  /** Expired token rows and long-dead sign-ins, deleted. */
  deletedTokens: number;
  deletedFamilies: number;
};

// ── Operator admin (`/api/dashboard/admin/*`) ──

/** Requests and cost over one window. */
export type DashboardAdminUsageWindow = {
  requests: number;
  costUsd: number;
};

/** One row of the admin users list. */
export type DashboardAdminUser = {
  id: string;
  email: string;
  name: string;
  firstSeen: string;
  /** The latest of a web sign-in, a request on the house ledger and an app token's use. */
  lastActive: string;
  /** `web` for everyone who signed in; `app` too when an app token family exists. */
  signInMethods: Array<"web" | "app">;
  operator: boolean;
  disabled: boolean;
  apps: DashboardAppGrant[];
  usage: {
    today: DashboardAdminUsageWindow;
    last7d: DashboardAdminUsageWindow;
    last30d: DashboardAdminUsageWindow;
  };
  budget: DashboardBudgetStatus;
  /** The per-user setting itself; absent when the default applies. */
  budgetOverride?: DashboardUserBudgetOverride;
};

/** One telemetry record of a user, read from the telemetry store's search API. */
export type DashboardAdminTelemetryRecord = {
  stream: string;
  /** ISO timestamp. */
  timestamp: string;
  severity?: string;
  body?: string;
  attributes: Record<string, string | number | boolean | null>;
};

/** `GET /api/dashboard/admin/users/:id/telemetry` */
export type DashboardAdminTelemetryResponse = {
  /** `false` when no telemetry target (or no search API) is configured. */
  configured: boolean;
  records: DashboardAdminTelemetryRecord[];
  /** Streams that could not be searched, by name; never the store's own error text. */
  failedStreams: string[];
};

/** `GET /api/dashboard/admin/users/:id` */
export type DashboardAdminUserDetail = DashboardAdminUser & {
  usageByProvider: DashboardUsageByProvider[];
  events: DashboardSttEventRecord[];
  traces: DashboardTraceSummary[];
};

/** `GET /api/dashboard/admin/totals` */
export type DashboardAdminTotals = {
  users: number;
  disabledUsers: number;
  activeToday: number;
  active7d: number;
  /** Transcription requests counted on the ledger (HTTP transcriptions and stream sessions). */
  dictations: { today: number; last7d: number };
  requests: { today: number; last7d: number };
  costUsd: { today: number; last7d: number };
  /** App events of the last 7 days, by `type`. */
  eventsByType: Record<string, number>;
  /** App events of the last 7 days whose type names an error or a failure. */
  errors7d: number;
  activeAppTokens: number;
};

// ── App events (`POST /v1/evals/stt/events`) ──
// Mounted with the STT evaluation collector (NEUROLINK_STT_EVAL_ENABLED=1), with or without the
// dashboard; the records are defined here so the dashboard's admin page can read them too.

/** The sending app, once per request. */
export type DashboardSttEventClient = {
  name: string;
  version: string;
  os: string;
  /** An anonymous id per installation. */
  install_id: string;
};

/** One app event as the app sends it. `data` never carries dictated text. */
export type DashboardSttEventInput = {
  /** The app's own id; a resend with the same id is stored once. */
  id: string;
  /** Unix seconds (fractional). */
  ts: number;
  type: string;
  /** The dictation it belongs to (the `/v1/evals/stt` call id), when there is one. */
  call_id?: string;
  data: Record<string, unknown>;
};

/** Body of `POST /v1/evals/stt/events`. */
export type DashboardSttEventsRequest = {
  client: DashboardSttEventClient;
  events: DashboardSttEventInput[];
};

/** Who sent an event, as the server identified the caller. */
export type DashboardSttEventOwner = {
  /** The person's id, or `api-key` / `anonymous` for a caller with no per-user identity. */
  userId: string;
  email?: string;
  /** The app token family the request came with, when it came with one. */
  grantId?: string;
};

/** One stored event, as `GET /v1/evals/stt/events` returns it. */
export type DashboardSttEventRecord = {
  id: string;
  ts: number;
  type: string;
  call_id?: string;
  data: Record<string, unknown>;
  install_id: string;
  client: { name: string; version: string; os: string };
  user_id: string;
  user_email?: string;
  grant_id?: string;
  /** Unix seconds the server stored it. */
  received_at: number;
};

/** Filters of `GET /v1/evals/stt/events`. */
export type DashboardSttEventsQuery = {
  type?: string;
  /** Unix seconds; events with `ts` at or after it. */
  since?: number;
  installId?: string;
  /** Only this user's events; `undefined` reads every user's (operators). */
  userId?: string;
  limit: number;
};

/** What a store answers to one accepted request. */
export type DashboardSttEventsAccepted = {
  accepted: number;
  /** Events whose id was already stored for this owner (not stored again). */
  duplicates: number;
};

/** An `app_events` row. */
export type DashboardSttEventRow = {
  owner_id: string;
  event_id: string;
  ts: number;
  type: string;
  call_id: string | null;
  data_json: string;
  install_id: string;
  client_name: string;
  client_version: string;
  client_os: string;
  user_email: string | null;
  grant_id: string | null;
  received_at: number;
};

// ── App consent page (dashboard /authorize) ──

/** `GET /api/auth/app/authorize/details`: what the dashboard's consent page shows, checked by the server. */
export type DashboardAppConsentDetails = {
  /** One-time token the decision POST must carry (bound to this session and request, 10 min). */
  consentToken: string;
  client: { id: string; name: string };
  /** The device the app named, if any. */
  deviceName?: string;
  /** The signed-in person the app will act as. */
  user: { email: string; name: string };
};

// ── Pagination ──
// Every list that can grow is read a page at a time: `?limit=` (default 50,
// at most 200 unless a route documents otherwise) and `?cursor=` (opaque,
// from the previous page's `nextCursor`). `nextCursor` is absent on the last
// page. An unreadable cursor is a 400 `DASHBOARD_VALIDATION`.

/** One page of a cursor-paginated list. */
export type DashboardPage<T> = {
  items: T[];
  /** Pass as `?cursor=` for the next page; absent on the last one. */
  nextCursor?: string;
};

/** `?limit=&cursor=` as the client sends them. */
export type DashboardPageQuery = {
  limit?: number;
  cursor?: string;
};

/**
 * A sortable analytics table's page: `sort` names a column the route lists
 * (an unknown one is a 400) and `order` its direction. A cursor belongs to
 * the order it was issued for: change the order, start without a cursor.
 */
export type DashboardAnalyticsPageQuery = DashboardPageQuery & {
  sort?: string;
  order?: "asc" | "desc";
};

/** `GET /api/dashboard/traces`, paginated: the existing response plus the cursor of the next page. */
export type DashboardTracesPage = DashboardTracesResponse & {
  nextCursor?: string;
};

/** `GET /api/dashboard/traces` query, paginated. */
export type DashboardTracesPageQuery = DashboardTracesQuery & {
  cursor?: string;
};

/** `GET /api/dashboard/admin/users/:id/telemetry`, paginated. */
export type DashboardAdminTelemetryPage = DashboardAdminTelemetryResponse & {
  nextCursor?: string;
};

/** `GET /v1/evals/stt/events`: `{ events }` as documented for Vaani, plus the next page's cursor. */
export type DashboardSttEventsPage = {
  events: DashboardSttEventRecord[];
  nextCursor?: string;
};

/** Where a keyset page of app events starts: after this event in newest-first order. */
export type DashboardSttEventsCursor = {
  ts: number;
  ownerId: string;
  eventId: string;
};

// ── Analytics (operators, `/api/dashboard/admin/analytics/*`) ──
// Aggregates only, computed on the server: never a raw log row, span or
// transcript. Raw records stay in OpenObserve (the telemetry store) and
// The STT evaluation Langfuse project; every figure carries a link
// there. Each endpoint takes `?range=24h|7d|30d` (default 7d) and is cached
// for 60 s per range. A store that cannot be reached is named in
// `unavailable` and its figures are `null`; the request still answers 200.

export type DashboardAnalyticsRange = "24h" | "7d" | "30d";

/** Hourly buckets for 24h, daily otherwise. */
export type DashboardAnalyticsBucket = "hour" | "day";

/** A data source an analytics figure is read from. */
export type DashboardAnalyticsSource =
  | "openobserve"
  | "ledger"
  | "evals"
  | "langfuse";

/** A deep link into the store that holds the raw records behind a figure. Opens in a new tab. */
export type DashboardAnalyticsLink = {
  label: string;
  href: string;
  target: "openobserve" | "langfuse";
};

export type DashboardAnalyticsWindow = {
  range: DashboardAnalyticsRange;
  bucket: DashboardAnalyticsBucket;
  /** ISO start of the window (inclusive). */
  start: string;
  /** ISO end of the window (now, exclusive). */
  end: string;
  /** ISO start of the previous window of the same length, which deltas compare against. */
  previousStart: string;
};

/** A figure for the window and the one before it. */
export type DashboardAnalyticsMetric = {
  /** `null` when its source is unavailable. */
  value: number | null;
  previous: number | null;
  /** `value / previous - 1`; `null` when either is null or `previous` is 0. */
  change: number | null;
};

/** What every analytics response carries. */
export type DashboardAnalyticsMeta = {
  window: DashboardAnalyticsWindow;
  /** ISO time the aggregate was computed (it may be served from the 60 s cache). */
  generatedAt: string;
  /** Sources that could not be read for this answer; their figures are `null` or empty. */
  unavailable: DashboardAnalyticsSource[];
};

/** One bucket of a series. */
export type DashboardAnalyticsPoint = {
  /** ISO bucket start. */
  t: string;
  value: number;
};

/** One row of a breakdown. */
export type DashboardAnalyticsBreakdownRow = {
  key: string;
  label: string;
  count: number;
  /** `count` over the breakdown's total, 0..1. */
  share: number;
  link?: DashboardAnalyticsLink;
};

/** `GET admin/analytics/overview` */
export type DashboardAnalyticsOverview = DashboardAnalyticsMeta & {
  users: {
    /** People who have signed in to this server, ever. */
    total: number;
    /** People first seen in the window. */
    new: DashboardAnalyticsMetric;
    /** Distinct people active in the last 24 h / 7 d / 30 d (independent of `range`), and the period before. */
    dau: DashboardAnalyticsMetric;
    wau: DashboardAnalyticsMetric;
    mau: DashboardAnalyticsMetric;
  };
  apps: {
    /** App sign-ins (token families) not revoked. */
    signedIn: number;
    /** Distinct named devices among them. */
    devices: number;
  };
  /**
   * Server requests in the access log: `/api/*` and `/v1/*`, health checks and
   * the monitor excluded. Live dictation streams are WebSockets and are not in it.
   */
  requests: DashboardAnalyticsMetric;
  /** {@link requests} by what they were for, most first. */
  requestsByKind: DashboardAnalyticsBreakdownRow[];
  /** `dictation.started` app events. */
  dictations: DashboardAnalyticsMetric;
  /** `meeting.started` app events. */
  meetings: DashboardAnalyticsMetric;
  /** Server-side transcriptions (`stt.transcribe` and `stt.transcribeStream` spans). */
  transcriptions: DashboardAnalyticsMetric;
  /** 5xx responses plus app events whose type names an error or a failure. */
  errors: DashboardAnalyticsMetric;
  /** 5xx responses over requests, 0..1. */
  errorRate: DashboardAnalyticsMetric;
  /** Ledger cost in USD over the days the window touches. */
  costUsd: DashboardAnalyticsMetric;
  links: DashboardAnalyticsLink[];
};

/** A provider and model row of the usage ledger. */
export type DashboardAnalyticsProviderRow = {
  provider: string;
  model: string;
  requests: number;
  tokensIn: number;
  tokensOut: number;
  costUsd: number;
};

/** `GET admin/analytics/usage` */
export type DashboardAnalyticsUsage = DashboardAnalyticsMeta & {
  series: {
    requests: DashboardAnalyticsPoint[];
    dictations: DashboardAnalyticsPoint[];
    activeUsers: DashboardAnalyticsPoint[];
  };
  /** Access-log requests by surface (chat, decide, voice, agents, …). */
  bySurface: DashboardAnalyticsBreakdownRow[];
  /** Ledger requests by provider and model. */
  byProvider: DashboardAnalyticsProviderRow[];
  /** App telemetry by app name and version (distinct installs). */
  byApp: DashboardAnalyticsBreakdownRow[];
  /** App telemetry by operating system (distinct installs). */
  byOs: DashboardAnalyticsBreakdownRow[];
  links: DashboardAnalyticsLink[];
};

/** A row of `GET admin/analytics/users` (paginated, most active first). */
export type DashboardAnalyticsTopUser = {
  userId: string;
  email: string;
  name?: string;
  requests: number;
  dictations: number;
  /** Minutes of audio Vaani recorded for them (dictations and meetings, as the app reports them); `null` with no app events. */
  audioMinutes: number | null;
  costUsd: number;
  errors: number;
  /** ISO; the latest of web, app, ledger and telemetry activity. */
  lastActive: string | null;
  /** The app version of their newest app event in the window, else the newest they ever sent. */
  appVersion: string | null;
  links: DashboardAnalyticsLink[];
};

export type DashboardAnalyticsLatency = {
  p50: number | null;
  p90: number | null;
  p99: number | null;
};

/** An STT engine's row of `GET admin/analytics/voice`. */
export type DashboardAnalyticsEngineRow = {
  engine: string;
  transcriptions: number;
  audioMinutes: number | null;
  errors: number;
  latencyMs: DashboardAnalyticsLatency;
  link?: DashboardAnalyticsLink;
};

/** `GET admin/analytics/voice` */
export type DashboardAnalyticsVoice = DashboardAnalyticsMeta & {
  dictations: DashboardAnalyticsMetric;
  transcriptions: DashboardAnalyticsMetric;
  audioMinutes: DashboardAnalyticsMetric;
  /** Server transcription latency (`stt.latency_ms`), milliseconds. */
  latencyMs: DashboardAnalyticsLatency;
  series: {
    dictations: DashboardAnalyticsPoint[];
    transcriptions: DashboardAnalyticsPoint[];
    latencyP90: DashboardAnalyticsPoint[];
  };
  byEngine: DashboardAnalyticsEngineRow[];
  byLanguage: DashboardAnalyticsBreakdownRow[];
  /** ok / empty / error from the spans, plus fallback from the spans' `stt.fallback_used`. */
  outcomes: DashboardAnalyticsBreakdownRow[];
  /** Transcriptions that fell back to another engine, 0..1. */
  fallbackRate: number | null;
  /** `dictation.fallback` events (a stream dropped, the app retried over HTTP) over `dictation.started`, 0..1. */
  streamFallbackRate: number | null;
  /** `dictation.insert` / `dictation.inserted` verdicts. */
  inserts: { landed: number; notLanded: number; unknown: number };
  /** `dictation.cancelled` events. */
  cancellations: number;
  /** How the window's dictations ended, from the app's events. */
  dictationOutcomes: DashboardAnalyticsDictationOutcomes;
  /** Where a dictation's time goes, per step, from the timings the app reports with each finished dictation. */
  dictationLatency: DashboardAnalyticsLatencyStep[];
  /** Transcriptions with no language recorded (live streams do not record one); left out of `byLanguage`. */
  languageUnknown: number;
  links: DashboardAnalyticsLink[];
};

/** Dictations in a window by how they ended. */
export type DashboardAnalyticsDictationOutcomes = {
  started: number;
  /** Text was typed (`dictation.finished`). */
  finished: number;
  /** Nothing was heard (`dictation.empty`). */
  empty: number;
  /** The person cancelled (`dictation.cancelled`). */
  cancelled: number;
  /** The stream and the upload fallback both failed (`fallback.failed`, failed `dictation.fallback`). */
  lost: number;
};

/** One step of a dictation's timeline: p50/p90 in the window and in the window before. */
export type DashboardAnalyticsLatencyStep = {
  key: string;
  label: string;
  /** What the step measures, in a sentence. */
  description: string;
  p50: number | null;
  p90: number | null;
  /** Dictations that reported this step. */
  n: number;
  previousP50: number | null;
  previousP90: number | null;
};

/** One histogram bin of per-call disagreement. */
export type DashboardAnalyticsHistogramBin = {
  /** Inclusive lower edge, 0..1. */
  from: number;
  /** Exclusive upper edge (the last bin includes 1 and anything above). */
  to: number;
  count: number;
};

/** A row of `GET admin/analytics/quality/calls` (paginated, worst first). No transcript text. */
export type DashboardAnalyticsEvalCall = {
  callId: string;
  primary: string;
  shadow: string;
  /** The primary's most frequent language. */
  language: string | null;
  disagreement: number | null;
  phoneticDisagreement: number | null;
  /** ISO time the collector last took a batch for it. */
  updatedAt: string;
  links: DashboardAnalyticsLink[];
};

/** `GET admin/analytics/quality` */
export type DashboardAnalyticsQuality = DashboardAnalyticsMeta & {
  /** Calls the collector took in the window. */
  callsCollected: number;
  /** Calls with both sides written, so a disagreement could be measured. */
  callsEvaluated: number;
  /** Calls whose shadow was `none` (nothing to compare). */
  callsWithoutShadow: number;
  disagreement: {
    mean: number | null;
    p50: number | null;
    p90: number | null;
    histogram: DashboardAnalyticsHistogramBin[];
  };
  /** Calls that ran a shadow but got nothing from it, over calls that ran one, 0..1. */
  shadowMissingRate: number | null;
  /**
   * Words lost at the end vs Wispr: over evaluated calls whose primary is
   * Wispr Flow, how many words at the very end of Wispr's text the shadow
   * engine lacks (word LCS alignment, counted in the
   * collector; no text leaves it).
   */
  tailLossVsWispr: {
    /** Calls compared (Wispr primary, both sides wrote text). */
    calls: number;
    /** Share of those calls losing two or more trailing words, 0..1. */
    shareLosing2Plus: number | null;
    /** Mean trailing words lost per call. */
    meanWordsLost: number | null;
  };
  byEnginePair: Array<{
    primary: string;
    shadow: string;
    calls: number;
    meanDisagreement: number | null;
  }>;
  byLanguage: Array<{
    language: string;
    calls: number;
    meanDisagreement: number | null;
  }>;
  evalTraces: { configured: boolean; projectUrl?: string };
  links: DashboardAnalyticsLink[];
};

export type DashboardAnalyticsErrorKind = "http" | "app_event" | "app_log";

/** A row of `GET admin/analytics/errors/groups` (paginated, most frequent first). */
export type DashboardAnalyticsErrorGroup = {
  /** Stable for the group: kind plus its key. */
  id: string;
  kind: DashboardAnalyticsErrorKind;
  /** Route family and status, event type, or app log area. */
  title: string;
  count: number;
  affectedUsers: number;
  /** ISO. */
  firstSeen: string | null;
  lastSeen: string | null;
  links: DashboardAnalyticsLink[];
};

/** `GET admin/analytics/errors` */
export type DashboardAnalyticsErrors = DashboardAnalyticsMeta & {
  total: DashboardAnalyticsMetric;
  /** Users who hit at least one error. */
  affectedUsers: number | null;
  series: {
    http: DashboardAnalyticsPoint[];
    app: DashboardAnalyticsPoint[];
  };
  byKind: DashboardAnalyticsBreakdownRow[];
  links: DashboardAnalyticsLink[];
};

/** `GET admin/analytics/users/:id`: one person's activity, aggregated. */
export type DashboardAnalyticsUserActivity = DashboardAnalyticsMeta & {
  userId: string;
  requests: number | null;
  dictations: number | null;
  transcriptions: number | null;
  audioMinutes: number | null;
  errors: number | null;
  latencyMs: DashboardAnalyticsLatency;
  bySurface: DashboardAnalyticsBreakdownRow[];
  byApp: DashboardAnalyticsBreakdownRow[];
  byOs: DashboardAnalyticsBreakdownRow[];
  eventsByType: DashboardAnalyticsBreakdownRow[];
  errorGroups: DashboardAnalyticsErrorGroup[];
  links: DashboardAnalyticsLink[];
};

/** A cursor's decoded sort key: compared element by element (numbers numerically, strings by code point). */
export type DashboardPageKey = ReadonlyArray<string | number>;

/** Filters of `GET /v1/evals/stt/events`, plus where the page starts. */
export type DashboardSttEventsPageQuery = DashboardSttEventsQuery & {
  /** Only events after this one in newest-first order. */
  after?: DashboardSttEventsCursor;
};

/** A page of an analytics table: the rows, the next page's cursor, and the window they cover. */
export type DashboardAnalyticsPage<T> = DashboardPage<T> &
  DashboardAnalyticsMeta;

// ── App downloads (Voice → Mac app) ──

/** `GET /api/dashboard/downloads/vaani`: the Mac app release the server can hand out, read from its `latest.json`. */
export type DashboardAppRelease = {
  available: boolean;
  /** Why it is not available (no build yet, or the file does not match its manifest). */
  reason?: string;
  name?: string;
  version?: string;
  build?: string;
  /** Bytes. */
  size?: number;
  sha256?: string;
  minimumSystemVersion?: string;
  architectures?: string[];
  notarized?: boolean;
  builtAt?: string;
  /** Same-origin URL that streams the file to a signed-in person. */
  downloadUrl?: string;
};

/** The Vaani build's `latest.json`, as read from disk: every field unchecked. */
export type DashboardAppReleaseManifest = {
  name?: unknown;
  version?: unknown;
  build?: unknown;
  file?: unknown;
  size?: unknown;
  sha256?: unknown;
  minimumSystemVersion?: unknown;
  architectures?: unknown;
  notarized?: unknown;
  builtAt?: unknown;
};

/** A release checked against its file: servable with its path, or not, with the reason in `release`. */
export type DashboardAppReleaseCheck =
  | { ok: true; path: string; release: DashboardAppRelease }
  | { ok: false; release: DashboardAppRelease };

// ── Voice server settings (operators, /api/dashboard/admin/server/*) ──

/**
 * When a server setting takes effect: `live` on the next call (the code reads
 * the variable per request), `restart` after the process restarts (it is read
 * once, at startup), `read-only` never from the dashboard (a secret or a piece
 * of infrastructure: only whether it is set is shown).
 */
export type DashboardServerSettingClass = "live" | "restart" | "read-only";

/** The page section a setting belongs to. */
export type DashboardServerSettingGroup =
  | "correction"
  | "engines"
  | "decisions"
  | "evals"
  | "budget";

/** Where the running value comes from: an operator's override, the process environment, or neither. */
export type DashboardServerSettingSource = "env" | "override" | "default";

/**
 * How a value is checked and edited. `writer`: a text provider id (or `none`
 * where `allowed` lists it); `model`: a model id the provider named by
 * `providerKey` serves; `engine`: an STT provider, alias or named endpoint;
 * `usd`: a non-negative daily amount, or an empty string for no limit.
 */
export type DashboardServerSettingKind =
  | "writer"
  | "model"
  | "engine"
  | "boolean"
  | "enum"
  | "integer"
  | "usd"
  | "json"
  | "secret";

/** Who last changed a setting, and when. */
export type DashboardServerSettingChange = { by: string; at: string };

/** One setting as the operator's page shows it. Values are environment text; `null` is unset. */
export type DashboardServerSetting = {
  key: string;
  label: string;
  group: DashboardServerSettingGroup;
  description: string;
  /** Facts worth knowing before changing it. */
  help?: string;
  class: DashboardServerSettingClass;
  kind: DashboardServerSettingKind;
  /** What the running process uses. Always `null` for a `read-only` setting: its value never leaves the server. */
  value: string | null;
  /** Whether the variable has a value in the running process (the only fact a `read-only` setting reports). */
  set: boolean;
  source: DashboardServerSettingSource;
  /** The value the process started with, before any override: what "Reset to server default" restores. */
  serverDefault: string | null;
  /** What an unset value means. */
  unsetMeans: string;
  /** A `restart` setting whose saved value differs from the running one: the value after the next restart. */
  pending?: string | null;
  restartRequired: boolean;
  /** The values the server accepts, when it is a closed set. */
  allowed?: string[];
  min?: number;
  max?: number;
  /** For a `model`: the setting that names its provider. */
  providerKey?: string;
  /** For a `writer`: the setting that names its model. */
  modelKey?: string;
  editable: boolean;
  /** Why an otherwise editable setting cannot be changed here. */
  notEditableReason?: string;
  lastChange?: DashboardServerSettingChange;
};

/** `GET /api/dashboard/admin/server/settings`. */
export type DashboardServerSettings = {
  settings: DashboardServerSetting[];
  /** Some `restart` setting has a saved value the running process does not use yet. */
  restartRequired: boolean;
  /** Whether `POST restart` can bring the process back (it runs under a supervisor that restarts it). */
  restart: { supported: boolean; reason?: string };
  /** When this process started. */
  startedAt: string;
};

/** `PUT /api/dashboard/admin/server/settings/:key`. A `writer` may carry its model in the same change. */
export type DashboardServerSettingInput = { value: string; model?: string };

export type DashboardServerSettingAuditAction = "set" | "reset" | "restart";

/** One row of the append-only change log. */
export type DashboardServerSettingAuditEntry = {
  id: number;
  at: string;
  by: string;
  key: string;
  action: DashboardServerSettingAuditAction;
  oldValue: string | null;
  newValue: string | null;
};

/** One named STT endpoint (`NEUROLINK_STT_ENDPOINTS`), probed at `<baseURL>/models`. */
export type DashboardServerEngineHealth = {
  name: string;
  baseURL: string;
  model?: string;
  ok: boolean;
  latencyMs?: number;
  status?: number;
  /** Whether the endpoint's `/models` listing names its configured model. */
  modelListed?: boolean;
  error?: string;
};

/** `GET /api/dashboard/admin/server/status`: what the running server uses, checked now. */
export type DashboardServerStatus = {
  checkedAt: string;
  defaultEngine: string;
  fallbackEngine: string | null;
  engines: DashboardServerEngineHealth[];
  decision: {
    /** The decision provider a call naming none uses; `null` when none is configured. */
    provider: string | null;
    model: string | null;
    /** Every decision provider the environment configures, in precedence order. */
    configured: string[];
  };
  writer: {
    enabled: boolean;
    provider: string | null;
    model: string | null;
    /** The newest generation on this writer the in-process trace store holds. */
    lastCall?: { at: string; latencyMs: number; ok: boolean };
  };
};

/** `POST /api/dashboard/admin/server/correction/test`: one sample rewrite on a writer (default: the running one). */
export type DashboardServerRewriteTestInput = {
  provider?: string;
  model?: string;
  text?: string;
};

export type DashboardServerRewriteTestResult = {
  provider: string;
  model: string | null;
  /** The correction layer's outcome: `ok`, or why it kept the input (`timeout`, `error`, `empty`, `dropped`, `added`). */
  status: string;
  latencyMs: number;
  input: string;
  output: string;
  error?: string;
};

/** `POST /api/dashboard/admin/server/restart`. */
export type DashboardServerRestartResult = {
  restarting: true;
  /** Seconds until the server should answer again. */
  backInSeconds: [number, number];
  message: string;
};

/** A `server_settings` row. */
export type DashboardServerSettingRow = {
  key: string;
  value: string;
  updated_by: string;
  updated_at: string;
};

/** A `server_settings_audit` row. */
export type DashboardServerSettingAuditRow = {
  id: number;
  at: string;
  actor: string;
  key: string;
  action: string;
  old_value: string | null;
  new_value: string | null;
};

/** What the server knows about one allowlisted setting (not sent as is; see `DashboardServerSetting`). */
export type DashboardServerSettingDefinition = {
  key: string;
  label: string;
  group: DashboardServerSettingGroup;
  description: string;
  help?: string;
  class: DashboardServerSettingClass;
  kind: DashboardServerSettingKind;
  unsetMeans: string;
  allowed?: readonly string[];
  min?: number;
  max?: number;
  providerKey?: string;
  modelKey?: string;
  /** `writer` / `engine`: whether `none` (off) is accepted. */
  allowsNone?: boolean;
};

/** A validated change: the text to store, or why it is refused. */
export type DashboardServerSettingCheck =
  | { ok: true; value: string }
  | { ok: false; reason: string };

// ============================================
// Monitor: the summary an external watchdog polls for alerting
// ============================================

/** Response counts for one window. `rejected413` also counts bodies refused before routing. */
export type DashboardMonitorRequestWindow = {
  total: number;
  s4xx: number;
  s5xx: number;
  rejected413: number;
  unauthorized401: number;
  rateLimited429: number;
  /** Errors the framework caught (a handler threw). */
  unhandled: number;
};

export type DashboardMonitorRequests = {
  windows: Record<DashboardMonitorWindow, DashboardMonitorRequestWindow>;
  /** Route families with 5xx answers in the last hour, most first. */
  top5xx: { route: string; n: number }[];
};

/** One minute of response counts in the monitor's in-memory ring. */
export type DashboardMonitorBucket = {
  minute: number;
  counts: DashboardMonitorRequestWindow;
  routes5xx: Map<string, number>;
};

/** The windows every count is given for. */
export type DashboardMonitorWindow = "5m" | "15m" | "1h" | "24h";

/** p50/p90 of one timing over a window, and how many values it read. */
export type DashboardMonitorPercentiles = {
  p50: number | null;
  p90: number | null;
  n: number;
};

/** App events of one window: a count per event type plus derived dictation figures. */
export type DashboardMonitorAppWindow = {
  types: Record<string, number>;
  /** People who sent any event. */
  users: number;
  /** Dictations that ended: finished + empty + lost. */
  dictations: number;
  /** Dictations the app could not deliver: `fallback.failed` + failed `dictation.fallback`. */
  lost: number;
  /** People with at least one lost dictation. */
  usersLosing: number;
  /** `dictation.finished` whose outcome was not pasted (e.g. `noPermission`). */
  notPasted: number;
};

export type DashboardMonitorVersionRow = {
  version: string;
  users: number;
  finished: number;
  empty: number;
  lost: number;
  fallbacks: number;
  crashes: number;
  hangs: number;
};

/** One event worth naming in an alert: what, when, whose (a label, never a token), and a short detail. */
export type DashboardMonitorIncident = {
  type: string;
  at: string;
  user: string;
  version: string;
  detail: string;
};

/** The latest memory reading of one install, and its reading about six hours earlier. */
export type DashboardMonitorAppMemory = {
  user: string;
  version: string;
  install: string;
  footprintMb: number;
  footprintMb6hAgo: number | null;
  at: string;
};

export type DashboardMonitorApp = {
  windows: Record<DashboardMonitorWindow, DashboardMonitorAppWindow>;
  /** `dictation.finished` timings over the last hour and the last seven days. */
  latency: {
    releaseToTypedMs: {
      "1h": DashboardMonitorPercentiles;
      "7d": DashboardMonitorPercentiles;
    };
    serverTotalMs: {
      "1h": DashboardMonitorPercentiles;
      "7d": DashboardMonitorPercentiles;
    };
    firstInterimMs: {
      "1h": DashboardMonitorPercentiles;
      "7d": DashboardMonitorPercentiles;
    };
  };
  /** Rates over the last seven days, the baseline the monitor compares an hour against. */
  baseline7d: DashboardMonitorAppWindow;
  versions24h: DashboardMonitorVersionRow[];
  incidents24h: DashboardMonitorIncident[];
  memory: DashboardMonitorAppMemory[];
};

export type DashboardMonitorAuth = {
  /** Grants ended in the last 24 hours, by why. */
  revocations24h: { reason: string; user: string; at: string }[];
  signIns24h: number;
  /** Refreshes whose answer the app never got, reissued instead of signing it out, in the last 24 hours. */
  refreshRecovered24h: number;
};

/** Server-side STT spans (OpenObserve) over the last hour; `null` when the store is not configured or did not answer. */
export type DashboardMonitorStt = {
  spans: number;
  errors: number;
  fallbacks: number;
  /** Whole-recording transcriptions that asked for correction (live streams do not report formatting). */
  formatEnabled: number;
  /** Of those, the ones whose text came back formatted. */
  formatted: number;
  byProvider: { provider: string; n: number; errors: number }[];
  /** Error-level log lines in the last 15 minutes, per stream. */
  errorLogs15m: Record<string, number>;
  /**
   * App events from 24 h to 10 min ago in the database and in the telemetry
   * store's copy (`vaani_events`); the analytics read the copy, so a gap means
   * wrong figures. `null` when the store could not be asked.
   */
  appEventsMirror: { database: number; telemetry: number } | null;
} | null;

/** One dependency the server needs, probed from the server's side. */
export type DashboardMonitorProbe = {
  name: string;
  ok: boolean;
  ms: number;
  /** HTTP status, when the probe got one. */
  status?: number;
  error?: string;
  /** When this result was measured (results are cached). */
  at: string;
};

export type DashboardMonitorDependencies = {
  claudeProxy: DashboardMonitorProbe | null;
  /** A one-word request to the writing model, at most every 15 minutes. */
  claudeCall: DashboardMonitorProbe | null;
  stt: DashboardMonitorProbe[];
  openObserve: DashboardMonitorProbe | null;
};

export type DashboardMonitorServer = {
  version: string;
  pid: number;
  uptimeS: number;
  rssMb: number;
  heapUsedMb: number;
  dbBytes: number | null;
  diskFreeBytes: number | null;
  diskTotalBytes: number | null;
};

/** `GET <base>/monitor/summary`: aggregates only; no dictated text, tokens or addresses. */
export type DashboardMonitorSummary = {
  generatedAt: string;
  server: DashboardMonitorServer;
  requests: DashboardMonitorRequests;
  app: DashboardMonitorApp;
  auth: DashboardMonitorAuth;
  stt: DashboardMonitorStt;
  dependencies: DashboardMonitorDependencies;
  /**
   * Transcription sockets open at the moment of the request (never cached).
   * Apps keep a stream connected between dictations, so a deploy waits on
   * `activeStreams` (audio in the last 30 s), not on `streams`. `null` when the server has no transcription socket.
   */
  liveSockets: {
    streams: number;
    /** Streams that took audio in the last 30 s: someone dictating or in a meeting. */
    activeStreams: number;
    listeners: number;
    realtime: number;
  } | null;
};

/** A person's counted speaking time in one language, decayed to now. */
export type DashboardLanguageStat = {
  language: string;
  /** Speech seconds, halved every 60 days. */
  seconds: number;
  utterances: number;
  updatedAt: string;
};

/** `GET /api/dashboard/languages`: the languages the server has learned for the signed-in person. */
export type DashboardMyLanguages = {
  /** The learned list, most spoken first; empty until there is enough history. */
  learned: string[];
  /** What their transcriptions are weighted by now (learned first, then the standard order). */
  preferences: Record<string, number>;
  /** Every counted language, including ones below the threshold. */
  stats: DashboardLanguageStat[];
};
