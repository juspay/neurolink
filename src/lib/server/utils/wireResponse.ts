/**
 * The reply of a route that frames its own response (`streaming.handlerFramed`)
 * as a web `Response`, mapped as `neurolink proxy` maps it: a `Response` as it
 * is, text chunks already framed for the wire, or a plain body.
 */

import { Readable } from "node:stream";
import { logger } from "../../utils/logger.js";
import { isWebResponse } from "../../utils/rawBody.js";

/** Statuses whose reply `Response` refuses to build with a body. */
export const BODYLESS_STATUSES = new Set([204, 205, 304]);

const ERROR_TYPE_STATUS: Record<string, number> = {
  invalid_request_error: 400,
  authentication_error: 401,
  permission_error: 403,
  not_found_error: 404,
  request_too_large: 413,
  rate_limit_error: 429,
  overloaded_error: 529,
};

/** Lets go of what a handler answered after its caller already got an error. */
export function discardLateResult(result: unknown): void {
  const release = async (): Promise<void> => {
    if (isWebResponse(result)) {
      await result.body?.cancel();
    } else if (
      typeof (result as { destroy?: unknown } | null | undefined)?.destroy ===
      "function"
    ) {
      // A Node stream nothing has read: `return()` on it would do nothing.
      const stream = result as {
        destroy: () => void;
        on?: (event: string, listener: () => void) => void;
      };
      stream.on?.("error", () => undefined);
      stream.destroy();
    } else if (
      result &&
      typeof result === "object" &&
      Symbol.asyncIterator in result
    ) {
      const late = result as AsyncIterable<unknown>;
      const iterator = late[Symbol.asyncIterator]();
      await iterator.return?.();
    }
  };
  void release().catch(() => undefined);
}

/**
 * The handler's result, or the deadline's rejection if that comes first; what
 * the handler answers after it is let go.
 */
export async function withinDeadline(
  work: unknown,
  deadline: Promise<never> | undefined,
): Promise<unknown> {
  const pending = Promise.resolve(work);
  if (!deadline) {
    return pending;
  }
  try {
    return await Promise.race([pending, deadline]);
  } catch (error) {
    void pending.then(discardLateResult, () => undefined);
    throw error;
  }
}

/** A high surrogate, whose other half is at the start of the next chunk. */
const SPLIT_PAIR = /[\uD800-\uDBFF]$/;

function textStream(source: AsyncIterable<string>): ReadableStream<Uint8Array> {
  const iterator = source[Symbol.asyncIterator]();
  const encoder = new TextEncoder();
  let cancelled = false;
  let held = "";
  /** Enqueues at least one byte, or closes: an empty chunk would stall. */
  const forward = async (
    controller: ReadableStreamDefaultController<Uint8Array>,
  ): Promise<void> => {
    for (;;) {
      const next = await iterator.next();
      if (cancelled) {
        return;
      }
      // Bytes go as they are, after any text held back before them.
      const chunk: unknown = next.value;
      let text = held;
      held = "";
      if (!next.done && !(chunk instanceof Uint8Array)) {
        // `undefined` sends nothing, as `TextEncoder` has it.
        text += chunk === undefined ? "" : String(chunk);
        held = SPLIT_PAIR.exec(text)?.[0] ?? "";
        text = text.slice(0, text.length - held.length);
      }
      if (text) {
        controller.enqueue(encoder.encode(text));
      }
      if (next.done) {
        controller.close();
        return;
      }
      if (chunk instanceof Uint8Array && chunk.length > 0) {
        controller.enqueue(new Uint8Array(chunk));
        return;
      }
      if (text) {
        return;
      }
    }
  };
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        await forward(controller);
      } catch (error) {
        if (!cancelled) {
          // The class only: the message may quote what an upstream sent.
          logger.debug("[wireResponse] Stream interrupted", {
            errorClass:
              error instanceof Error ? error.constructor.name : typeof error,
          });
          controller.enqueue(
            encoder.encode(
              `event: error\ndata: ${JSON.stringify({ type: "error", error: { type: "api_error", message: "Stream interrupted" } })}\n\n`,
            ),
          );
          controller.close();
        }
      }
    },
    cancel() {
      cancelled = true;
      // Not awaited: a generator finishes its pending step before it returns.
      void iterator.return?.().catch(() => undefined);
    },
  });
}

/** Headers published on the context are added where the reply lacks them. */
export function toWireResponse(
  result: unknown,
  contextHeaders: Record<string, string> = {},
): Response {
  // `defaults` apply only where neither the reply nor the context says.
  const withContext = (
    own?: HeadersInit,
    defaults: Record<string, string> = {},
  ): Headers => {
    const headers = new Headers(own);
    for (const [key, value] of [
      ...Object.entries(contextHeaders),
      ...Object.entries(defaults),
    ]) {
      if (!headers.has(key)) {
        headers.set(key, value);
      }
    }
    // Keeps a proxy in front from holding events back.
    if (headers.get("content-type")?.includes("text/event-stream")) {
      if (!headers.has("x-accel-buffering")) {
        headers.set("x-accel-buffering", "no");
      }
    }
    return headers;
  };

  // A 204 or 205 ends at its headers; a route's `content-length` would leave
  // the caller waiting for a body. A 304's headers describe the cached one.
  const bodyless = (status: number, headers: Headers): Headers => {
    if (status === 204 || status === 205) {
      headers.delete("content-length");
      headers.delete("content-type");
    }
    return headers;
  };

  if (isWebResponse(result)) {
    return new Response(result.body, {
      status: result.status,
      headers: bodyless(result.status, withContext(result.headers)),
    });
  }
  if (result && typeof result === "object" && Symbol.asyncIterator in result) {
    const headers = withContext();
    // Set over the context: middleware must not relabel or cache a stream.
    headers.set("content-type", "text/event-stream");
    headers.set("cache-control", "no-cache");
    headers.set("x-accel-buffering", "no");
    return new Response(textStream(result as AsyncIterable<string>), {
      headers,
    });
  }

  if (typeof result === "string" || result instanceof Uint8Array) {
    // Copied: a Buffer may be a view into a larger, shared allocation.
    return new Response(
      typeof result === "string" ? result : new Uint8Array(result),
      {
        headers: withContext(undefined, {
          "content-type":
            typeof result === "string"
              ? "text/plain; charset=utf-8"
              : "application/octet-stream",
        }),
      },
    );
  }

  let status = 200;
  let body: unknown = result === undefined ? {} : result;
  if (result && typeof result === "object") {
    if ("httpStatus" in result) {
      const { httpStatus, ...rest } = result as Record<string, unknown>;
      status = typeof httpStatus === "number" ? httpStatus : 500;
      body = rest;
    } else if ((result as { type?: unknown }).type === "error") {
      const type = (result as { error?: { type?: string } }).error?.type;
      status =
        type && Object.hasOwn(ERROR_TYPE_STATUS, type)
          ? ERROR_TYPE_STATUS[type]
          : 502;
    }
  }
  if (BODYLESS_STATUSES.has(status)) {
    return new Response(null, {
      status,
      headers: bodyless(status, withContext()),
    });
  }
  return new Response(JSON.stringify(body), {
    status,
    headers: withContext(undefined, { "content-type": "application/json" }),
  });
}

/**
 * The reply body for the adapters that write to a Node response. Destroying the
 * stream, as each framework does when the client leaves, cancels the body at
 * once, pending read included.
 */
export function toNodeStream(body: ReadableStream<Uint8Array>): Readable {
  const reader = body.getReader();
  return new Readable({
    read() {
      reader.read().then(
        ({ done, value }) => this.push(done ? null : value),
        (error: Error) => this.destroy(error),
      );
    },
    destroy(error, callback) {
      void reader.cancel().catch(() => undefined);
      callback(error);
    },
  });
}
