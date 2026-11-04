/**
 * Browser providers and the opt-in browser tool set (`createBrowserTools`).
 * The Playwright shapes are structural: `playwright` is not a runtime
 * dependency, so no emitted declaration may name a Playwright type.
 */

import type { ZodType } from "zod";

/** Names of the built-in browser providers. */
export type BrowserBuiltinProviderName = "playwright-local" | "cdp";

/** Viewport of a new browser page. */
export type BrowserViewport = { width: number; height: number };

/** Options shared by every provider. */
export type BrowserProviderCommonConfig = {
  /** Viewport for new pages. Default 1280x800. */
  viewport?: BrowserViewport;
  /** User agent for new pages. Default: the browser's own. */
  userAgent?: string;
};

/** Launch a local Chromium through Playwright (needs `playwright` installed). */
export type BrowserPlaywrightLocalConfig = BrowserProviderCommonConfig & {
  name: "playwright-local";
  /** Default true. */
  headless?: boolean;
  /** Use this Chromium/Chrome binary instead of Playwright's download. */
  executablePath?: string;
  /** A Playwright channel such as "chrome" or "msedge". */
  channel?: string;
  /** Extra Chromium command-line arguments. */
  launchArgs?: string[];
};

/** Attach to an already running browser over the Chrome DevTools Protocol. */
export type BrowserCdpConfig = BrowserProviderCommonConfig & {
  name: "cdp";
  /** `ws://…` (or `http://host:port`) endpoint of the browser. */
  wsEndpoint: string;
  /** Headers sent with the websocket upgrade. */
  headers?: Record<string, string>;
};

/**
 * Configuration of a provider added with `registerBrowserProvider`. `options`
 * is handed to the registered factory untouched.
 */
export type BrowserCustomProviderConfig = BrowserProviderCommonConfig & {
  /** The name the provider was registered under. */
  name: string;
  /** Provider-specific options, interpreted by the registered factory. */
  options?: Record<string, unknown>;
};

/** Configuration of one browser provider. */
export type BrowserProviderConfig =
  | BrowserPlaywrightLocalConfig
  | BrowserCdpConfig
  | BrowserCustomProviderConfig;

// ---------------------------------------------------------------------------
// Minimal structural Playwright surface
// ---------------------------------------------------------------------------

/** A network request seen by a route handler. */
export type BrowserPwRequest = {
  url(): string;
  isNavigationRequest(): boolean;
  /** The request this one is a redirect hop of, when it is one. */
  redirectedFrom?(): unknown;
  /** The frame that issued the request (throws for a worker's request). */
  frame?(): { parentFrame(): unknown };
};

/** A route handed to a route handler. */
export type BrowserPwRoute = {
  request(): BrowserPwRequest;
  continue(): Promise<void>;
  abort(errorCode?: string): Promise<void>;
};

/** A page WebSocket handed to a WebSocket route handler. */
export type BrowserPwWebSocketRoute = {
  url(): string;
  connectToServer(): unknown;
  close(options?: { code?: number; reason?: string }): Promise<void>;
};

/** A page response. */
export type BrowserPwResponse = { status(): number };

/** The subset of a Playwright `Page` the tools use. */
export type BrowserPwPage = {
  goto(
    url: string,
    options?: { timeout?: number; waitUntil?: string },
  ): Promise<BrowserPwResponse | null>;
  url(): string;
  title(): Promise<string>;
  evaluate<R, A>(fn: string | ((arg: A) => R), arg?: A): Promise<R>;
  click(selector: string, options?: { timeout?: number }): Promise<void>;
  fill(
    selector: string,
    value: string,
    options?: { timeout?: number },
  ): Promise<void>;
  press(
    selector: string,
    key: string,
    options?: { timeout?: number },
  ): Promise<void>;
  screenshot(options?: {
    fullPage?: boolean;
    type?: "png";
    timeout?: number;
  }): Promise<Buffer>;
  waitForLoadState(
    state?: string,
    options?: { timeout?: number },
  ): Promise<void>;
  close(): Promise<void>;
};

/** The subset of a Playwright `BrowserContext` the providers use. */
export type BrowserPwContext = {
  newPage(): Promise<BrowserPwPage>;
  route(
    url: string,
    handler: (route: BrowserPwRoute) => Promise<void> | void,
  ): Promise<void>;
  /** Route the page's WebSockets (Playwright 1.48+). */
  routeWebSocket?(
    url: RegExp,
    handler: (socket: BrowserPwWebSocketRoute) => Promise<void> | void,
  ): Promise<void>;
  /** Subscribe to every request the context issues, redirect hops included. */
  on?(event: "request", listener: (request: BrowserPwRequest) => void): unknown;
  close(): Promise<void>;
};

/** The subset of a Playwright `Browser` the providers use. */
export type BrowserPwBrowser = {
  newContext(options?: {
    viewport?: BrowserViewport;
    userAgent?: string;
    serviceWorkers?: "allow" | "block";
  }): Promise<BrowserPwContext>;
  isConnected(): boolean;
  version(): string;
  close(): Promise<void>;
};

/** The subset of Playwright's `chromium` launcher the providers use. */
export type BrowserPwChromium = {
  launch(options?: {
    headless?: boolean;
    executablePath?: string;
    channel?: string;
    args?: string[];
  }): Promise<BrowserPwBrowser>;
  connectOverCDP(
    endpoint: string,
    options?: { headers?: Record<string, string>; timeout?: number },
  ): Promise<BrowserPwBrowser>;
};

// ---------------------------------------------------------------------------
// Provider contract
// ---------------------------------------------------------------------------

/** One isolated page (its own context: cookies, storage) from a provider. */
export type BrowserProviderSession = {
  page: BrowserPwPage;
  context: BrowserPwContext;
  close(): Promise<void>;
};

/**
 * A source of browser sessions. Implement it and register a factory with
 * `registerBrowserProvider` to plug in another backend.
 */
export type BrowserProvider = {
  readonly name: string;
  /** Open a fresh, isolated session. */
  createSession(): Promise<BrowserProviderSession>;
  /**
   * Called when the pool's last session closed: release whatever keeps the
   * process alive and reacquire it on the next `createSession`.
   */
  onIdle?(): void | Promise<void>;
  /** Called by the pool before it opens a session. */
  onActive?(): void;
  /** Release everything the provider holds. Never throws. */
  close(): Promise<void>;
};

/**
 * A registry factory. The built-in ones load their provider with a dynamic
 * import; a registered one should do the same for anything heavy.
 */
export type BrowserProviderFactory = (
  config: BrowserProviderConfig,
) => Promise<BrowserProvider> | BrowserProvider;

// ---------------------------------------------------------------------------
// Pool and tools
// ---------------------------------------------------------------------------

/** Options of a browser session pool. */
export type BrowserPoolConfig = {
  /** Open sessions allowed at once. Default 4. */
  maxSessions?: number;
  /** Close a session unused for this long. Default 300000 (5 min); 0 = never. */
  sessionIdleTimeoutMs?: number;
};

/** A session held by the pool. */
export type BrowserPooledSession = {
  id: string;
  page: BrowserPwPage;
  context: BrowserPwContext;
  createdAt: number;
  lastUsedAt: number;
};

/** Internal pool bookkeeping for one open session. */
export type BrowserPoolEntry = {
  record: BrowserPooledSession;
  session: BrowserProviderSession;
  timer: NodeJS.Timeout | undefined;
};

/** Configuration of `createBrowserTools` / `createBrowserToolkit`. */
export type BrowserToolsConfig = BrowserPoolConfig & {
  /** Provider name or full config. Default "playwright-local". */
  provider?: string | BrowserProviderConfig;
  /** Allow navigation and sub-requests to private/loopback hosts. Default false. */
  allowPrivateNetwork?: boolean;
  /** Register `browserEvaluate`. Default false. */
  allowEvaluate?: boolean;
  /** Register `browserInspectStyles`. Default false. */
  allowInspectStyles?: boolean;
  /** Navigation timeout. Default 30000. */
  navigationTimeoutMs?: number;
  /** Click/type timeout. Default 10000. */
  actionTimeoutMs?: number;
  /**
   * Where screenshots go; a `path` must resolve inside it. Default: a fresh
   * private directory under the OS temp dir, created on the first screenshot.
   */
  screenshotDir?: string;
  /** Default `maxChars` of `browserSnapshot`. Default 20000. */
  snapshotMaxChars?: number;
};

/** Result of every browser tool. Tools never throw. */
export type BrowserToolResult =
  | ({ success: true } & Record<string, unknown>)
  | { success: false; error: string };

/**
 * One browser tool, in the shape `neurolink.registerTools()` accepts. A
 * `context.abortSignal` passed to `execute` cancels the call.
 */
export type BrowserTool = {
  name: string;
  description: string;
  inputSchema: ZodType;
  execute: (params: unknown, context?: unknown) => Promise<BrowserToolResult>;
};

/** The tools map returned by `createBrowserTools`. */
export type BrowserToolsMap = Record<string, BrowserTool>;

/** Tools plus the handle that releases them. */
export type BrowserToolkit = {
  tools: BrowserToolsMap;
  /** Close every session and the provider. */
  close(): Promise<void>;
  /** Ids of the sessions currently open. */
  sessionIds(): string[];
};

/** Computed styles of one element, as reported by `browserInspectStyles`. */
export type BrowserElementStyles = {
  selector: string;
  matched: number;
  styles?: Record<string, string>;
};

/** Output of the in-page snapshot script. */
export type BrowserPageSnapshot = {
  text: string;
  refs: number;
  truncated: boolean;
};

/** Output of the in-page style inspection script (`browserInspectStyles`). */
export type BrowserPageStyleReport = {
  elements: BrowserElementStyles[];
  /** `:root` / `html` custom properties and their computed values. */
  rootVariables: Record<string, string>;
  /** How many custom properties were found (may exceed `rootVariables`). */
  variableCount: number;
  /** `@font-face` rules: family, src, weight, style. */
  fontFaces: Array<Record<string, string>>;
  /** Font families the page actually loaded. */
  loadedFonts: string[];
  /** Cross-origin stylesheets whose rules could not be read. */
  inaccessibleStylesheets: number;
};

/** Role lookup tables handed to the in-page snapshot script. */
export type BrowserSnapshotRoleTables = {
  skipTags: string[];
  interactiveRoles: string[];
  leafRoles: string[];
  structuralRoles: string[];
  /** Implicit role by lower-case tag name. */
  tagRoles: Record<string, string>;
  /** Implicit role of `<input>` by type; "" means not exposed. */
  inputRoles: Record<string, string>;
};

/** Argument of the in-page snapshot script. */
export type BrowserSnapshotScriptArg = {
  maxChars: number;
  attr: string;
  tables: BrowserSnapshotRoleTables;
};

/** Argument of the in-page style inspection script. */
export type BrowserStyleScriptArg = {
  selectors: string[];
  properties: string[];
  maxVariables: number;
};

/** What the request guard of one session reports back to the tools. */
export type BrowserRequestGuard = {
  /** Host of the last navigation request the guard aborted; clears it. */
  takeBlockedNavigation(): string | undefined;
  /**
   * Host of a blocked address a redirect hop reached; waits for pending
   * verdicts and clears it.
   */
  takeRedirectViolation(): Promise<string | undefined>;
};

/** Shared state the individual browser tool builders close over. */
export type BrowserToolRuntime = {
  allowPrivateNetwork: boolean;
  navigationTimeoutMs: number;
  actionTimeoutMs: number;
  snapshotMaxChars: number;
  screenshotDir(): Promise<string>;
  getPool(): Promise<BrowserSessionPoolHandle>;
  session(id: string): Promise<BrowserPooledSession>;
  target(input: { ref?: string; selector?: string }): string;
  describeFailure(sessionId: string, error: unknown): Error;
  /** Throws (and blanks the page) when a redirect reached a blocked host. */
  enforcePolicy(session: BrowserPooledSession): Promise<void>;
  rememberGuard(sessionId: string, guard: BrowserRequestGuard): void;
  forgetGuard(sessionId: string): void;
};

/** What the tool builders need from a session pool. */
export type BrowserSessionPoolHandle = {
  readonly provider: BrowserProvider;
  open(): Promise<BrowserPooledSession>;
  get(id: string): BrowserPooledSession | undefined;
  release(id: string): Promise<boolean>;
};
