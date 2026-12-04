/**
 * Conversation memory endpoints — the server's `memoryRoutes.ts` as typed calls. Under `perUserAuth` every
 * route answers for the signed-in person only; `stats` needs an admin role and answers 403 otherwise.
 * Message shape mirrors `ChatMessage` in the server's `types/conversation.ts`.
 */
import type { DashboardPageQuery } from "@nl-types";
import { api, pageQuery } from "./client";

const BASE = "/api";

export type MemoryMessageRole = "user" | "assistant" | "system" | "tool_call" | "tool_result";

export type MemoryMessage = {
  id: string;
  role: MemoryMessageRole;
  content: string;
  timestamp?: string;
  tool?: string;
  toolCallId?: string;
  args?: Record<string, unknown>;
  result?: { success?: boolean; type?: string; error?: string };
  metadata?: Record<string, unknown>;
};

/** A listing row. Redis sessions carry `sessionId`; the in-memory manager carries `id`; some only `{ id }`. */
export type MemorySessionSummary = {
  id?: string;
  sessionId?: string;
  title?: string;
  userId?: string;
  messageCount?: number;
  createdAt?: string;
  updatedAt?: string;
  metadata?: Record<string, unknown>;
  messages?: MemoryMessage[];
};

export type MemorySessionsResponse =
  | MemorySessionSummary[]
  | {
      sessions: MemorySessionSummary[];
      total?: number;
      limit?: number;
      offset?: number;
      message?: string;
      /** Present when another page follows; pass it back as `cursor`. */
      nextCursor?: string;
    };

export type MemoryStats = { totalSessions?: number; totalTurns?: number; message?: string };
export type MemoryStatsResponse = {
  available: boolean;
  type: string;
  stats: MemoryStats;
  timestamp: string;
};
export type MemoryHealth = { available: boolean; type: string; timestamp: string };

export type MemorySessionDetail = MemorySessionSummary & {
  messages?: MemoryMessage[];
  lastApiTokenCount?: { inputTokens?: number; outputTokens?: number; totalTokens?: number };
  /** The stored summary that condenses older turns, when the manager has written one. */
  summarizedMessage?: string;
};
export type MemorySessionResponse = { session: MemorySessionDetail };
export type MemoryMessagesResponse = {
  sessionId: string;
  messages: MemoryMessage[];
  total: number;
  limit: number;
  offset: number;
};
export type MemoryClearResponse = { success: boolean; sessionId: string; message?: string };

export const memory = {
  sessions: (page: DashboardPageQuery = {}) =>
    api<MemorySessionsResponse>(
      `${BASE}/memory/sessions${pageQuery({ limit: page.limit ?? 50, cursor: page.cursor })}`,
    ),
  stats: () => api<MemoryStatsResponse>(`${BASE}/memory/stats`),
  health: () => api<MemoryHealth>(`${BASE}/memory/health`),
  get: (id: string) =>
    api<MemorySessionResponse>(`${BASE}/memory/sessions/${encodeURIComponent(id)}`),
  messages: (id: string, offset = 0, limit = 100) =>
    api<MemoryMessagesResponse>(
      `${BASE}/memory/sessions/${encodeURIComponent(id)}/messages?limit=${limit}&offset=${offset}`,
    ),
  clear: (id: string) =>
    api<MemoryClearResponse>(`${BASE}/memory/sessions/${encodeURIComponent(id)}`, {
      method: "DELETE",
    }),
};

/** The id a session is addressed by on the wire, whichever field the manager used. */
export function sessionIdOf(session: MemorySessionSummary): string {
  return session.sessionId ?? session.id ?? "";
}

/** Both listing shapes as one, plus the server's note when a manager cannot list per user. */
export function normaliseSessions(response: MemorySessionsResponse): {
  sessions: MemorySessionSummary[];
  message?: string;
  nextCursor?: string;
} {
  if (Array.isArray(response)) {
    return { sessions: response };
  }
  return {
    sessions: response.sessions ?? [],
    message: response.message,
    nextCursor: response.nextCursor,
  };
}

/** A readable store name from the manager's class name (`RedisConversationMemoryManager` → `Redis`). */
export function storeLabel(type: string | undefined): string {
  if (!type || type === "none") {
    return "none";
  }
  if (/redis/i.test(type)) {
    return "Redis";
  }
  if (/conversationmemorymanager/i.test(type)) {
    return "In-memory";
  }
  return type;
}

/** Every message of a session: the session object's own array, or the paged route until `total` is reached. */
export async function allSessionMessages(
  id: string,
  session?: MemorySessionDetail,
): Promise<MemoryMessage[]> {
  if (Array.isArray(session?.messages)) {
    return session.messages;
  }
  const out: MemoryMessage[] = [];
  let offset = 0;
  for (;;) {
    const page = await memory.messages(id, offset);
    out.push(...page.messages);
    offset += page.messages.length;
    if (page.messages.length === 0 || offset >= page.total) {
      break;
    }
  }
  return out;
}

/** `provider · model` of the last assistant turn that recorded them, else an empty string. */
export function sessionModelLabel(messages: MemoryMessage[]): string {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m?.role !== "assistant") {
      continue;
    }
    const provider = typeof m.metadata?.provider === "string" ? m.metadata.provider : "";
    const model =
      typeof m.metadata?.model === "string"
        ? m.metadata.model
        : typeof m.metadata?.modelUsed === "string"
          ? m.metadata.modelUsed
          : "";
    const label = [provider, model].filter(Boolean).join(" · ");
    if (label) {
      return label;
    }
  }
  return "";
}
