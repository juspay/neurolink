/**
 * Network policy for browser sessions. Navigation targets are checked before
 * `goto`; unless private networks are allowed, a per-context guard aborts
 * requests and WebSockets to blocked hosts and flags redirect hops, which
 * Playwright does not route. A context that cannot be guarded is refused.
 * Names resolve in this process, not in a remote browser.
 */

import type {
  BrowserPwContext,
  BrowserPwRequest,
  BrowserPwRoute,
  BrowserPwWebSocketRoute,
  BrowserRequestGuard,
} from "../types/index.js";
import { logger } from "../utils/logger.js";
import { validateAndResolveUrl } from "../utils/ssrfGuard.js";

/** How long a host's verdict is reused before it is resolved again. */
const VERDICT_TTL_MS = 30_000;
const MAX_VERDICTS = 500;

/** Reject anything but http(s), and private hosts unless allowed. */
export async function assertNavigableUrl(
  url: string,
  allowPrivateNetwork: boolean,
): Promise<string> {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error("Invalid URL: an absolute http(s) URL is required");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(
      `Only http(s) URLs can be opened; got "${parsed.protocol}"`,
    );
  }
  if (!allowPrivateNetwork) {
    try {
      await validateAndResolveUrl(parsed.href, { allowInsecure: true });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(
        `Navigation blocked by the private-network policy (set allowPrivateNetwork: true to permit): ${message}`,
        { cause: error },
      );
    }
  }
  return parsed.href;
}

/** `ws:`/`wss:` as the `http:`/`https:` origin the range check understands. */
function httpOrigin(url: URL): string | undefined {
  switch (url.protocol) {
    case "http:":
    case "ws:":
      return `http://${url.host}`;
    case "https:":
    case "wss:":
      return `https://${url.host}`;
    default:
      return undefined;
  }
}

function isTopFrame(request: BrowserPwRequest): boolean {
  try {
    return !request.frame?.().parentFrame();
  } catch {
    return false;
  }
}

/** Install the request guard; rejects when the context cannot intercept. */
export async function installRequestGuard(
  context: BrowserPwContext,
): Promise<BrowserRequestGuard> {
  const verdicts = new Map<string, { at: number; verdict: Promise<boolean> }>();
  const pending = new Set<Promise<void>>();
  let blockedNavigation: string | undefined;
  let redirectViolation: string | undefined;

  const allowed = (origin: string): Promise<boolean> => {
    const now = Date.now();
    const cached = verdicts.get(origin);
    if (cached && now - cached.at < VERDICT_TTL_MS) {
      return cached.verdict;
    }
    if (verdicts.size >= MAX_VERDICTS) {
      verdicts.clear();
    }
    const verdict = validateAndResolveUrl(`${origin}/`, {
      allowInsecure: true,
    }).then(
      () => true,
      () => false,
    );
    verdicts.set(origin, { at: now, verdict });
    return verdict;
  };

  const parse = (raw: string): URL | undefined => {
    try {
      return new URL(raw);
    } catch {
      return undefined;
    }
  };

  const onRoute = async (route: BrowserPwRoute): Promise<void> => {
    const request = route.request();
    const url = parse(request.url());
    const origin = url ? httpOrigin(url) : undefined;
    // data:, blob:, about: and the like never leave the browser.
    if (!url || !origin || (await allowed(origin))) {
      await route.continue().catch(() => {});
      return;
    }
    // Only a top-level navigation explains a failed `goto` or click; an
    // aborted frame or sub-resource leaves the page itself usable.
    const navigation = request.isNavigationRequest() && isTopFrame(request);
    if (navigation) {
      blockedNavigation = url.host;
    }
    if (logger.shouldLog("debug")) {
      logger.debug("[browser] blocked private-network request", {
        host: url.host,
        navigation,
      });
    }
    await route.abort("blockedbyclient").catch(() => {});
  };

  const onWebSocket = async (
    socket: BrowserPwWebSocketRoute,
  ): Promise<void> => {
    const url = parse(socket.url());
    const origin = url ? httpOrigin(url) : undefined;
    if (url && origin && (await allowed(origin))) {
      socket.connectToServer();
      return;
    }
    if (logger.shouldLog("debug")) {
      logger.debug("[browser] blocked private-network websocket", {
        host: url?.host,
      });
    }
    await socket
      .close({ code: 1008, reason: "blocked by the private-network policy" })
      .catch(() => {});
  };

  // Redirect hops are continued by the browser without reaching `onRoute`.
  const onRequest = (request: BrowserPwRequest): void => {
    if (!request.redirectedFrom?.()) {
      return;
    }
    const url = parse(request.url());
    const origin = url ? httpOrigin(url) : undefined;
    if (!url || !origin) {
      return;
    }
    const check = allowed(origin).then((ok) => {
      if (!ok) {
        redirectViolation = url.host;
        if (logger.shouldLog("debug")) {
          logger.debug("[browser] redirect reached a private-network host", {
            host: url.host,
          });
        }
      }
    });
    pending.add(check);
    void check.finally(() => pending.delete(check));
  };

  if (
    typeof context.route !== "function" ||
    typeof context.routeWebSocket !== "function" ||
    typeof context.on !== "function"
  ) {
    throw new Error(
      "this browser cannot intercept requests (Playwright 1.48+ with request and WebSocket routing is needed)",
    );
  }
  await context.route("**/*", onRoute);
  await context.routeWebSocket(/.*/, onWebSocket);
  context.on("request", onRequest);

  return {
    takeBlockedNavigation: () => {
      const host = blockedNavigation;
      blockedNavigation = undefined;
      return host;
    },
    takeRedirectViolation: async () => {
      while (pending.size > 0) {
        await Promise.all([...pending]);
      }
      const host = redirectViolation;
      redirectViolation = undefined;
      return host;
    },
  };
}
