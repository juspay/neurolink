/**
 * The reply of a middleware that answered a request itself: it returned a
 * value and never called `next()`. The value reads as a route handler's
 * result does, and an `httpStatus` on it is the reply's status, with or
 * without an `error`.
 */

import type { ServerContext } from "../../types/index.js";
import { isWebResponse } from "../../utils/rawBody.js";
import { createErrorResponse, isErrorResponse } from "./validation.js";

export function toMiddlewareReply(
  value: unknown,
  ctx: ServerContext,
): Response {
  const web = isWebResponse(value) ? value : undefined;
  const headers = new Headers(web?.headers);
  for (const [key, header] of Object.entries(ctx.responseHeaders ?? {})) {
    if (!web?.headers.has(key)) {
      headers.set(key, header);
    }
  }
  if (!web && !headers.has("content-type")) {
    headers.set("content-type", "application/json");
  }
  if (isWebResponse(value)) {
    return new Response(value.body, { status: value.status, headers });
  }
  const metadata = {
    requestId: ctx.requestId,
    timestamp: new Date().toISOString(),
  };
  const own = (value as { httpStatus?: unknown } | null | undefined)
    ?.httpStatus;
  if (!isErrorResponse(value) && typeof own === "number") {
    const { httpStatus: _status, ...data } = value as { httpStatus: number };
    return new Response(
      [204, 205, 304].includes(own) ? null : JSON.stringify({ data, metadata }),
      { status: own, headers },
    );
  }
  return isErrorResponse(value)
    ? new Response(
        JSON.stringify({
          error: value.error,
          metadata: { ...value.metadata, ...metadata },
        }),
        {
          // Without its own status, the one that goes with the error code.
          status:
            value.httpStatus ??
            createErrorResponse(value.error.code, value.error.message)
              .httpStatus,
          headers,
        },
      )
    : new Response(JSON.stringify({ data: value, metadata }), { headers });
}
