/**
 * Scripted OpenAI-compatible provider on 127.0.0.1. Replays the replies of one
 * parity case in order (the last reply repeats) and logs every request.
 */
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import type { Duplex } from "node:stream";

export type ScriptedReply = {
  status?: number;
  headers?: Record<string, string>;
  /** A JSON body. */
  json?: unknown;
  /** A raw body, sent as is. */
  text?: string;
  /**
   * SSE data frames: objects are serialised, strings are sent verbatim, and
   * `{ repeat, frame }` sends `frame` that many times with `{i}` replaced by
   * the count, starting at 0.
   */
  sse?: unknown[];
  /** Append `data: [DONE]`. Default true for `sse`. */
  done?: boolean;
  /** Drop the connection after the body instead of ending the response. */
  cut?: boolean;
  /** Wait before sending anything. */
  delayMs?: number;
};

export type LoggedRequest = {
  method: string;
  path: string;
  headers: Record<string, string>;
  body: unknown;
  /** The body's bytes, when they are not UTF-8 and `body` has lost some. */
  invalidUtf8?: string;
  /** Present when the previous reply carried retry-after. */
  waitedRetryAfter?: boolean;
};

/** Transport details that differ between HTTP clients and carry no meaning. */
const IGNORED_HEADERS = new Set([
  "host",
  "connection",
  "content-length",
  "accept-encoding",
  "accept-language",
  "sec-fetch-mode",
  "user-agent",
]);

async function readBody(req: IncomingMessage): Promise<Buffer> {
  const parts: Buffer[] = [];
  for await (const part of req) {
    parts.push(part as Buffer);
  }
  return Buffer.concat(parts);
}

/** UTF-8 that keeps a byte-order mark and says when bytes were not UTF-8. */
export function decodeUtf8(bytes: Uint8Array): {
  text: string;
  invalidUtf8?: string;
} {
  const text = new TextDecoder("utf-8", { ignoreBOM: true }).decode(bytes);
  try {
    new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    return { text };
  } catch {
    return { text, invalidUtf8: Buffer.from(bytes).toString("base64") };
  }
}

const JSON_TOKEN = /"(?:\\.|[^"\\])*"|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/g;

/**
 * Whether JSON text holds a number that parsing would change: a whole number
 * above 2^53, or one too large to be finite.
 */
export function losesNumbers(text: string): boolean {
  return (text.match(JSON_TOKEN) ?? []).some(
    (token) =>
      !token.startsWith('"') &&
      (/^-?\d+$/.test(token)
        ? !Number.isSafeInteger(Number(token))
        : !Number.isFinite(Number(token))),
  );
}

/**
 * JSON where the text is JSON and its numbers survive parsing; otherwise the
 * text itself. A JSON string stays as sent, so that the quoted
 * `"[DONE]"` is not taken for the bare one.
 */
export function parsed(text: string): unknown {
  try {
    const value = JSON.parse(text);
    return typeof value === "string" || losesNumbers(text) ? text : value;
  } catch {
    return text;
  }
}

/** Every value of a repeated header is kept, not only the first. */
function requestHeaders(req: IncomingMessage): Record<string, string> {
  return Object.fromEntries(
    Object.entries(req.headersDistinct)
      .filter(([name]) => !IGNORED_HEADERS.has(name))
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .map(([name, values]) => [name, (values ?? []).join(", ")]),
  );
}

function expandFrames(frames: unknown[]): string[] {
  return frames.flatMap((frame) => {
    if (typeof frame === "string") {
      return [frame];
    }
    // Only an object with a count and a frame is a group; `null` is a frame.
    const group = frame as { repeat?: unknown; frame?: unknown } | null;
    if (typeof group?.repeat !== "number" || group.frame === undefined) {
      return [JSON.stringify(frame)];
    }
    const template = JSON.stringify(group.frame);
    return Array.from({ length: group.repeat }, (_, i) =>
      template.split("{i}").join(String(i)),
    );
  });
}

/** The exact body the provider sends for a reply. */
export function replyBody(reply: ScriptedReply): string {
  if (!reply.sse) {
    // `null` is a body of its own; only an absent one gets the default.
    return (
      reply.text ?? JSON.stringify(reply.json === undefined ? {} : reply.json)
    );
  }
  let body = "";
  for (const frame of expandFrames(reply.sse)) {
    body += `data: ${frame}\n\n`;
  }
  if (reply.done !== false && !reply.cut) {
    body += "data: [DONE]\n\n";
  }
  return body;
}

/** The seconds a reply asks for, if it asks. An empty value asks for nothing. */
function retryAfterSeconds(reply: ScriptedReply): number | undefined {
  const value = Object.entries(reply.headers ?? {}).find(
    ([name]) => name.toLowerCase() === "retry-after",
  )?.[1];
  const seconds = String(value ?? "").trim() ? Number(value) : NaN;
  return Number.isFinite(seconds) ? seconds : undefined;
}

/** False when the caller had gone before anything could be sent. */
async function send(
  res: ServerResponse,
  reply: ScriptedReply,
): Promise<boolean> {
  if (reply.delayMs) {
    await new Promise((resolve) => setTimeout(resolve, reply.delayMs).unref());
  }
  if (res.destroyed) {
    return false;
  }
  // The same test as `replyBody`, so that the type matches the body.
  const isStream = Boolean(reply.sse);
  res.writeHead(reply.status ?? 200, {
    "content-type": isStream ? "text/event-stream" : "application/json",
    ...reply.headers,
  });
  const body = replyBody(reply);
  if (reply.cut) {
    // Give the client time to read the partial body before the socket dies.
    res.write(body, () => setTimeout(() => res.destroy(), 50));
    return true;
  }
  res.end(body);
  return true;
}

export async function startFakeProvider(replies: ScriptedReply[]): Promise<{
  url: string;
  requests: LoggedRequest[];
  /** When the last request arrived or finished arriving. */
  lastActivity: () => number;
  close: () => Promise<void>;
}> {
  const requests: LoggedRequest[] = [];
  let retryAfter: { at: number; seconds: number } | undefined;
  let activity = 0;
  const log = (req: IncomingMessage): LoggedRequest => {
    activity = Date.now();
    const request: LoggedRequest = {
      method: req.method ?? "",
      path: req.url ?? "",
      headers: requestHeaders(req),
      body: "",
    };
    requests.push(request);
    return request;
  };
  const server = createServer((req, res) => {
    void (async () => {
      const arrived = Date.now();
      const reply = replies[Math.min(requests.length, replies.length - 1)];
      // Logged before the body is in, so that an unfinished request shows.
      const request = log(req);
      if (retryAfter) {
        request.waitedRetryAfter =
          arrived - retryAfter.at >= retryAfter.seconds * 1000 - 50;
      }
      const { text, invalidUtf8 } = decodeUtf8(await readBody(req));
      activity = Date.now();
      request.body = parsed(text);
      if (invalidUtf8) {
        request.invalidUtf8 = invalidUtf8;
      }
      if (!reply) {
        res.writeHead(500).end("no scripted reply");
        return;
      }
      // An earlier reply's wait says nothing about a call made during this one.
      retryAfter = undefined;
      const sent = await send(res, reply);
      // The wait counts from the reply, not from before its delay. Nothing can
      // arrive between the send and this line, however fast the caller is.
      const seconds = retryAfterSeconds(reply);
      retryAfter =
        sent && seconds !== undefined ? { at: Date.now(), seconds } : undefined;
    })().catch(() => res.destroy());
  });
  // Bytes that are no request. Other socket errors are a client going away.
  server.on("clientError", (error: NodeJS.ErrnoException, socket: Duplex) => {
    if (error.code?.startsWith("HPE_")) {
      activity = Date.now();
      requests.push({ method: "", path: "", headers: {}, body: error.code });
    }
    socket.destroy();
  });
  // These never reach the handler above, and are calls all the same.
  for (const event of ["connect", "upgrade"]) {
    server.on(event, (req: IncomingMessage, socket: Duplex) => {
      log(req);
      socket.destroy();
    });
  }
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("fake provider has no port");
  }
  return {
    url: `http://127.0.0.1:${address.port}`,
    requests,
    lastActivity: () => activity,
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}
