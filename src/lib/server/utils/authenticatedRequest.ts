/**
 * Set on `ctx.metadata` of a request that middleware marked
 * `authenticates: true` applied to, whether or not the handler's context
 * carries the user it found.
 */
export const BEHIND_AUTHENTICATION = "neurolink:behindAuthentication";

/**
 * Set on `ctx.metadata` of a request whose reply middleware said is not to be
 * shared, where the handler's context does not carry that middleware's headers.
 */
export const UNSHARED_REPLY = "neurolink:unsharedReply";

/** Whether the response headers say the reply is not for another request. */
export function saysUnshared(
  headers: Record<string, string> | undefined,
): boolean {
  return Object.entries(headers ?? {}).some(
    ([name, value]) =>
      name.toLowerCase() === "cache-control" &&
      /\b(no-store|no-cache|private)\b/i.test(value),
  );
}

/** The same, for a reply middleware said depends on a request header. */
export const VARIED_REPLY = "neurolink:variedReply";

/** Whether the response headers name request headers the reply depends on. */
export function saysVaried(
  headers: Record<string, string> | undefined,
): boolean {
  return Object.keys(headers ?? {}).some(
    (name) => name.toLowerCase() === "vary",
  );
}
