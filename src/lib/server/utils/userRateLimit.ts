/**
 * A small fixed-window limiter for routes that keep their own allowance,
 * apart from the server-wide limit: app events and OTLP ingestion, so a
 * chatty logger never eats the requests dictation needs. Counted per caller:
 * the person (`ctx.user.id`) when the server identified one, else the peer
 * address. In memory, per process.
 */

import type {
  ServerContext,
  ServerUserRateLimitConfig,
  ServerUserRateLimitDecision,
} from "../../types/index.js";

const SWEEP_EVERY = 1000;

export class ServerUserRateLimiter {
  private readonly windows = new Map<
    string,
    { count: number; resetAt: number }
  >();
  private calls = 0;

  constructor(private readonly config: ServerUserRateLimitConfig) {}

  /** Count one request for `key`. */
  take(key: string, now: number = Date.now()): ServerUserRateLimitDecision {
    this.calls += 1;
    if (this.calls % SWEEP_EVERY === 0) {
      for (const [k, entry] of this.windows) {
        if (entry.resetAt <= now) {
          this.windows.delete(k);
        }
      }
    }
    let entry = this.windows.get(key);
    if (!entry || entry.resetAt <= now) {
      entry = { count: 0, resetAt: now + this.config.windowMs };
      this.windows.set(key, entry);
    }
    entry.count += 1;
    return {
      allowed: entry.count <= this.config.maxRequests,
      limit: this.config.maxRequests,
      remaining: Math.max(0, this.config.maxRequests - entry.count),
      resetAt: entry.resetAt,
    };
  }
}

/** Who a request counts against: the person, else the peer address, else one shared bucket. */
export function rateLimitKeyOf(
  ctx: Pick<ServerContext, "user" | "remoteAddress">,
): string {
  const user = ctx.user;
  if (user && user.shared !== true && typeof user.id === "string" && user.id) {
    return `user:${user.id}`;
  }
  return `addr:${ctx.remoteAddress?.trim() || "unknown"}`;
}

/** `X-RateLimit-*` headers for a decision, plus `Retry-After` when it refused. */
export function rateLimitHeaders(
  decision: ServerUserRateLimitDecision,
  now: number = Date.now(),
): Record<string, string> {
  const headers: Record<string, string> = {
    "x-ratelimit-limit": String(decision.limit),
    "x-ratelimit-remaining": String(decision.remaining),
    "x-ratelimit-reset": String(Math.ceil(decision.resetAt / 1000)),
  };
  if (!decision.allowed) {
    headers["retry-after"] = String(
      Math.max(0, Math.ceil((decision.resetAt - now) / 1000)),
    );
  }
  return headers;
}

/** A positive integer from the environment, else `fallback`. */
export function positiveIntFromEnv(name: string, fallback: number): number {
  const value = Number(process.env[name]?.trim());
  return Number.isInteger(value) && value > 0 ? value : fallback;
}

/** The JSON 429 these routes answer with; the message is fixed. */
export function rateLimitedResponse(
  ctx: Pick<ServerContext, "requestId">,
  decision: ServerUserRateLimitDecision,
): Response {
  return new Response(
    JSON.stringify({
      error: {
        code: "RATE_LIMIT_EXCEEDED",
        message:
          "Too many requests to this route; wait until x-ratelimit-reset.",
      },
      metadata: {
        requestId: ctx.requestId,
        timestamp: new Date().toISOString(),
      },
    }),
    {
      status: 429,
      headers: {
        "content-type": "application/json; charset=utf-8",
        ...rateLimitHeaders(decision),
      },
    },
  );
}
