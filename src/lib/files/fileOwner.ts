import type { FileOwner } from "../types/index.js";
import { ScopedStorage } from "../utils/scopedStorage.js";

const running = new ScopedStorage<FileOwner>();

/** Run `callback` as the turn that `owner` stands for. */
export function runWithFileOwner<T>(
  owner: FileOwner | undefined,
  callback: () => T,
): T {
  return owner ? running.run(owner, callback) : callback();
}

/** Like {@link runWithFileOwner}, for a turn that is over when `callback` is. */
export async function runFileTurn<T>(
  owner: FileOwner,
  callback: () => Promise<T>,
): Promise<T> {
  try {
    return await running.run(owner, callback);
  } finally {
    owner.ended = true;
  }
}

/** The turn this code runs in, if it runs in one. */
export function currentFileOwner(): FileOwner | undefined {
  return running.getStore();
}

/** Runs work later, from another turn's code, as the turn running now. */
export function captureFileOwner(): <T>(callback: () => T) => T {
  const owner = currentFileOwner() ?? { ended: true };
  return (callback) => running.run(owner, callback);
}

/**
 * An owner for a new turn, inside the turn that is running, if any. A call
 * that names no ids has those of that turn, or outside one those of `host`,
 * the instance's `setToolContext()` value. They are read once, when the turn
 * starts.
 */
export function newFileOwner(context?: unknown, host?: unknown): FileOwner {
  const enclosing = currentFileOwner();
  const inTurn = isLive(enclosing);
  const ids = inTurn ? (enclosing?.ended ? undefined : enclosing) : host;
  const owner: FileOwner = {
    enclosing: inTurn ? enclosing : undefined,
    defaults: {
      sessionId: idOf(ids, "sessionId"),
      userId: idOf(ids, "userId"),
    },
  };
  identifyFileOwner(owner, context);
  return owner;
}

/** Work started in a turn, such as a timer, can outlive it. */
function isLive(owner: FileOwner | undefined): boolean {
  return owner !== undefined && (!owner.ended || isLive(owner.enclosing));
}

function idOf(context: unknown, key: string): string | number | undefined {
  if (typeof context !== "object" || context === null) {
    return undefined;
  }
  const value: unknown = Reflect.get(context, key);
  return (typeof value === "string" && value !== "") ||
    typeof value === "number"
    ? value
    : undefined;
}

/**
 * Give an owner the user and session of a call's `context`. Without a session
 * the owner is the one call: a user alone does not join two.
 */
export function identifyFileOwner(
  owner: FileOwner | undefined,
  context: unknown,
): void {
  if (!owner) {
    return;
  }
  const sessionId = idOf(context, "sessionId");
  const userId = idOf(context, "userId");
  const ids =
    sessionId === undefined && userId === undefined
      ? owner.defaults
      : { sessionId, userId };
  owner.sessionId = ids?.sessionId;
  owner.userId = ids?.userId;
}

/**
 * The browser build keeps no async context, so no turn could be told from
 * another there, not even the one that attached the file.
 */
let tracksTurns: boolean | undefined;

/**
 * Whether the running turn may use a file. A file without an owner was
 * registered by a host in a registry of its own, and is open to that host.
 *
 * A call made inside a turn, such as a worker's, also reaches the files of
 * that turn while it runs, unless a call on the way names another user.
 */
export function mayUseFile(
  file: FileOwner | undefined,
  shareInSession: boolean,
): boolean {
  tracksTurns ??= running.run({}, () => currentFileOwner() !== undefined);
  if (!file || !tracksTurns) {
    return true;
  }
  let userId: FileOwner["userId"];
  for (let turn = currentFileOwner(); turn; turn = turn.enclosing) {
    if (
      userId !== undefined &&
      turn.userId !== undefined &&
      turn.userId !== userId
    ) {
      return false;
    }
    userId ??= turn.userId;
    if (turn.ended) {
      continue;
    }
    if (
      turn === file ||
      (turn.sessionId !== undefined &&
        turn.sessionId === file.sessionId &&
        (shareInSession || turn.userId === file.userId))
    ) {
      return true;
    }
  }
  return false;
}
