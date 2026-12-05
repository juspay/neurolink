import type {
  DashboardAgent,
  DashboardAgentInput,
  DashboardAppConsentDetails,
  DashboardAppGrant,
  DashboardBudgetStatus,
  DashboardCatalog,
  DashboardCustomEndpoint,
  DashboardCustomEndpointInput,
  DashboardPage,
  DashboardPageQuery,
  DashboardProviderModels,
  DashboardSessionInfo,
  DashboardUsageSummary,
  DashboardUserKey,
  DashboardUserKeyInput,
} from "@nl-types";
import { api, collectPages, pageQuery } from "./client";

export { ApiError, describeError, isRouteMissing, onUnauthenticated } from "./client";

const BASE = "/api";

/** Typed endpoints, one object per server route group. Pages call these and nothing else. */
export const auth = {
  me: () => api<DashboardSessionInfo>(`${BASE}/auth/me`),
  logout: () => api<void>(`${BASE}/auth/logout`, { method: "POST" }),
  /** Where the browser goes to sign in; the server redirects to Google and back. */
  googleStartUrl: (returnTo = "/") =>
    `${BASE}/auth/google?return_to=${encodeURIComponent(returnTo)}`,
};

/** "Sign in with NeuroLink" for apps: the consent page's data and where its decision is posted. */
export const appConsent = {
  details: (query: string) =>
    api<DashboardAppConsentDetails>(`${BASE}/auth/app/authorize/details?${query}`),
  /** The decision is a real form POST: the server answers with a redirect to the app. */
  decisionUrl: `${BASE}/auth/app/authorize`,
};

export const catalog = {
  get: () => api<DashboardCatalog>(`${BASE}/dashboard/catalog`),
};

/** What a provider serves for the key a call would use, and whether it may be offered now. */
export const providerModels = {
  get: (id: string, signal?: AbortSignal) =>
    api<DashboardProviderModels>(`${BASE}/dashboard/providers/${encodeURIComponent(id)}/models`, {
      signal,
    }),
};

/** The user's own OpenAI-compatible endpoints; the catalog lists each as `custom:<slug>`. */
export const endpoints = {
  list: () => api<DashboardCustomEndpoint[]>(`${BASE}/dashboard/endpoints`),
  save: (input: DashboardCustomEndpointInput) =>
    api<DashboardCustomEndpoint>(`${BASE}/dashboard/endpoints`, { method: "POST", body: input }),
  remove: (slug: string) =>
    api<void>(`${BASE}/dashboard/endpoints/${encodeURIComponent(slug)}`, { method: "DELETE" }),
};

export const agents = {
  /** One page, most recently updated first; `q` filters by name and description on the server. */
  list: (page: DashboardPageQuery & { q?: string } = {}) =>
    api<DashboardPage<DashboardAgent>>(
      `${BASE}/dashboard/agents${pageQuery({ limit: page.limit, cursor: page.cursor, q: page.q })}`,
    ),
  /** Every agent (pages of 200), for pickers. */
  all: () => collectPages((cursor) => agents.list({ limit: 200, cursor })),
  get: (id: string) => api<DashboardAgent>(`${BASE}/dashboard/agents/${encodeURIComponent(id)}`),
  create: (input: DashboardAgentInput) =>
    api<DashboardAgent>(`${BASE}/dashboard/agents`, { method: "POST", body: input }),
  update: (id: string, input: DashboardAgentInput) =>
    api<DashboardAgent>(`${BASE}/dashboard/agents/${encodeURIComponent(id)}`, {
      method: "PUT",
      body: input,
    }),
  remove: (id: string) =>
    api<void>(`${BASE}/dashboard/agents/${encodeURIComponent(id)}`, { method: "DELETE" }),
};

export const keys = {
  list: () => api<DashboardUserKey[]>(`${BASE}/dashboard/keys`),
  set: (input: DashboardUserKeyInput) =>
    api<DashboardUserKey>(`${BASE}/dashboard/keys/${encodeURIComponent(input.provider)}`, {
      method: "PUT",
      // A keyless provider is stored with its base URL alone.
      body: { ...(input.apiKey ? { apiKey: input.apiKey } : {}), extra: input.extra },
    }),
  remove: (provider: string) =>
    api<void>(`${BASE}/dashboard/keys/${encodeURIComponent(provider)}`, { method: "DELETE" }),
};

/** Apps signed in with "Sign in with NeuroLink" (token families), for Settings. */
export const apps = {
  /** One page, most recently used first. */
  list: (page: DashboardPageQuery = {}) =>
    api<DashboardPage<DashboardAppGrant>>(`${BASE}/dashboard/apps${pageQuery({ ...page })}`),
  /** Same-origin cookie POST, so the server's Origin check passes; ends that grant's tokens. */
  revoke: (id: string) =>
    api<{ revoked: boolean }>(`${BASE}/auth/app/revoke`, { method: "POST", body: { id } }),
};

export const usage = {
  summary: (days = 7) => api<DashboardUsageSummary>(`${BASE}/dashboard/usage?days=${days}`),
  budget: () => api<DashboardBudgetStatus>(`${BASE}/dashboard/budget`),
};

export type MemorySession = {
  id: string;
  userId?: string;
  title?: string;
  messageCount?: number;
  createdAt?: string;
  updatedAt?: string;
  metadata?: Record<string, unknown>;
};

/** Existing NeuroLink routes the dashboard reuses as they are. */
export const memory = {
  /** One page of sessions; the server adds `nextCursor` when more follow. */
  sessions: (page: DashboardPageQuery = {}) =>
    api<MemorySession[] | { sessions: MemorySession[]; nextCursor?: string }>(
      `${BASE}/memory/sessions${pageQuery({ ...page })}`,
    ),
};
