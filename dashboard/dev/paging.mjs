// Cursor pagination for the mocks, the same contract as the server's (src/lib/server/dashboard/pagination.ts):
// `?limit=` (default 50, at most 200) and an opaque `?cursor=` naming the last item's position.
export function pageOf(list, url, defaultLimit = 50) {
  const raw = Number.parseInt(url.searchParams.get("limit") ?? "", 10);
  const limit = Number.isFinite(raw) && raw > 0 ? Math.min(raw, 200) : defaultLimit;
  const cursor = url.searchParams.get("cursor");
  let start = 0;
  if (cursor) {
    try {
      start = Number(JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"))[0]) || 0;
    } catch {
      start = 0;
    }
  }
  const items = list.slice(start, start + limit);
  return {
    items,
    ...(start + limit < list.length
      ? { nextCursor: Buffer.from(JSON.stringify([start + limit])).toString("base64url") }
      : {}),
  };
}
