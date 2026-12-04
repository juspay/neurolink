/**
 * Chat transport: drives the server's `POST /api/agent/stream` (SSE) and adapts it to the component
 * library's `ChatTransport` contract, so `ChatController` owns message state and the page only renders.
 *
 * Wire format (HonoServerAdapter.handleStreamingResponse): each SSE frame is `data: <JSON>` where the JSON
 * is a StreamEvent with a `type` — `text` (`content`), `error` (`error.{code,message,status}`), tool and
 * metadata events pass through with their own `type` — and the stream closes with `data: [DONE]`.
 */
import type {
  ChatError,
  ChatStreamHandlers,
  ChatTransport,
  ChatTransportInput,
} from "@juspay/svelte-ui-components";

export type ChatThinkingLevel = "minimal" | "low" | "medium" | "high";
export const THINKING_LEVELS: readonly ChatThinkingLevel[] = ["minimal", "low", "medium", "high"];

/** One step of a provider fallback chain, tried in order when the call fails to start. */
export type ChatFallbackStep = { provider: string; model?: string };

export type ChatSettings = {
  provider?: string;
  model?: string;
  systemPrompt?: string;
  temperature?: number;
  maxTokens?: number;
  /** Tool names the model may call; undefined = the server's default set. */
  tools?: string[];
  /** Knowledge collection ids attached as a `search_knowledge_base` tool. */
  collections?: string[];
  /** Skill names to preload (`skills.preload`), so their instructions are in context from the start. */
  skills?: string[];
  /** `thinkingConfig.thinkingLevel`, for providers and models that reason. */
  thinkingLevel?: ChatThinkingLevel;
  /** Structured output: a JSON Schema as the person typed it (validated before it is sent). */
  schema?: string;
  /** `maxSteps`: tool-execution rounds before the model must answer. */
  maxSteps?: number;
  /** `toolChoice`: "auto" | "none" | "required", or one tool's name to force it. */
  toolChoice?: string;
  /** Providers to try in order when the first one fails to start the stream. */
  fallback?: ChatFallbackStep[];
  /** `timeout` for the whole call, in seconds. */
  timeoutSeconds?: number;
};

/** The request settings that the stream route may or may not take; the base four always go. */
export type ChatOptionalField =
  | "attachments"
  | "collections"
  | "skills"
  | "thinkingLevel"
  | "schema"
  | "maxSteps"
  | "toolChoice"
  | "fallback"
  | "timeout";

/**
 * What `POST /api/agent/stream` accepts today: its body is `AgentExecuteRequestSchema` (server
 * `utils/validation.ts`), a strict allowlist — input `{ text, images, files }`, provider, model,
 * systemPrompt, temperature, maxTokens, tools, sessionId. Anything else is stripped by zod, so a control for
 * a `false` field is shown disabled and nothing is sent for it. Flip a flag when the route gains the field;
 * the body below already carries the proposed wire name.
 */
export const STREAM_ROUTE_ACCEPTS: Readonly<Record<ChatOptionalField, boolean>> = {
  attachments: true,
  collections: false,
  skills: true,
  thinkingLevel: true,
  schema: true,
  maxSteps: true,
  toolChoice: true,
  fallback: true,
  timeout: true,
};

/** The stream route refuses more than this; the request is clamped instead. */
const MAX_STEPS_LIMIT = 50;
const TIMEOUT_SECONDS_LIMIT = 600;

export const NOT_ACCEPTED_YET = "Not accepted by the server's stream route yet.";

/** Parses the schema box: `null` when empty, the object when it is a JSON object, or the problem. */
export function parseSchema(
  text: string | undefined,
): { ok: true; value: Record<string, unknown> | null } | { ok: false; error: string } {
  const trimmed = text?.trim() ?? "";
  if (!trimmed) return { ok: true, value: null };
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { ok: false, error: 'A JSON Schema is an object, e.g. { "type": "object" }.' };
    }
    return { ok: true, value: parsed as Record<string, unknown> };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : "Not valid JSON." };
  }
}

/** `toolChoice` as the SDK takes it: a mode, or `{ type: "tool", toolName }` for one named tool. */
export function toolChoiceValue(
  choice: string | undefined,
): "auto" | "none" | "required" | { type: "tool"; toolName: string } | undefined {
  if (!choice) return undefined;
  if (choice === "auto" || choice === "none" || choice === "required") return choice;
  return { type: "tool", toolName: choice };
}

/**
 * Whether a provider/model pair takes a thinking level: Anthropic Claude, and Gemini 2.5+ / 3 wherever
 * they are served (CLAUDE.md "Thinking Level"; `supportsThinkingConfig` in the SDK). The catalog route does
 * not report this per model, so it is inferred from the names.
 */
export function supportsThinkingLevel(
  provider: string | undefined,
  model: string | undefined,
): boolean {
  if (!provider) return false;
  if (provider === "anthropic") return true;
  return /claude|gemini-(2\.5|3)/i.test(model ?? "");
}

export type ChatAttachments = { images?: string[]; files?: string[] };

/** The JSON body of one turn: the always-accepted fields, plus each optional field the route accepts. */
export function buildStreamBody(
  text: string,
  settings: ChatSettings,
  attachments: ChatAttachments,
  sessionId: string,
): Record<string, unknown> {
  const accepts = STREAM_ROUTE_ACCEPTS;
  const schema = parseSchema(settings.schema);
  const toolChoice = toolChoiceValue(settings.toolChoice);
  const fallback = (settings.fallback ?? []).filter((step) => step.provider);
  const withAttachments = accepts.attachments
    ? {
        ...(attachments.images?.length ? { images: attachments.images } : {}),
        ...(attachments.files?.length ? { files: attachments.files } : {}),
      }
    : {};
  return {
    input: { text, ...withAttachments },
    provider: settings.provider || undefined,
    model: settings.model || undefined,
    systemPrompt: settings.systemPrompt || undefined,
    temperature: settings.temperature,
    maxTokens: settings.maxTokens,
    tools: settings.tools,
    ...(accepts.collections && settings.collections?.length
      ? { collections: settings.collections }
      : {}),
    ...(accepts.skills && settings.skills?.length ? { skills: { preload: settings.skills } } : {}),
    ...(accepts.thinkingLevel &&
    settings.thinkingLevel &&
    supportsThinkingLevel(settings.provider, settings.model)
      ? { thinkingConfig: { thinkingLevel: settings.thinkingLevel } }
      : {}),
    ...(accepts.schema && schema.ok && schema.value ? { schema: schema.value } : {}),
    ...(accepts.maxSteps && settings.maxSteps
      ? { maxSteps: Math.min(settings.maxSteps, MAX_STEPS_LIMIT) }
      : {}),
    ...(accepts.toolChoice && toolChoice ? { toolChoice } : {}),
    ...(accepts.fallback && fallback.length ? { fallback } : {}),
    ...(accepts.timeout && settings.timeoutSeconds
      ? { timeout: Math.min(Math.max(settings.timeoutSeconds, 1), TIMEOUT_SECONDS_LIMIT) * 1000 }
      : {}),
    stream: true,
    sessionId,
  };
}

/** Everything the UI may want to show about a turn beyond its text. */
export type ChatTurnEvent =
  | { kind: "tool-call"; name: string; args?: unknown; id?: string }
  | { kind: "tool-result"; name: string; result?: unknown; id?: string; error?: string }
  | { kind: "usage"; input?: number; output?: number; total?: number }
  | { kind: "metadata"; data: unknown };

/** A failed turn as the page shows it: a title, the server's own fixed message, and what to do next. */
export type ChatFailure = {
  code: string;
  title: string;
  message: string;
  hint?: string;
  /** The failure says the provider (for this key) is unusable now, so pickers should re-check it. */
  providerUnusable: boolean;
};

const GENERIC_SERVER_MESSAGE = "An internal error occurred";

/**
 * Turn any error a chat turn can end with (an SSE `error` event, a non-2xx response, a dropped
 * connection) into words a person can act on. Never "500 Internal Server Error": the server's messages
 * are fixed text by design, and a bare status gets a sentence of its own.
 */
export function describeChatFailure(error: ChatError): ChatFailure {
  const code = error.code ?? "STREAM_ERROR";
  const serverMessage =
    error.message && error.message !== GENERIC_SERVER_MESSAGE && !/^HTTP_\d+$/.test(error.message)
      ? error.message
      : undefined;
  const base = { code, providerUnusable: false };
  switch (code) {
    case "PROVIDER_MODEL_UNAVAILABLE":
      return {
        ...base,
        title: "This model is not available.",
        message: serverMessage ?? "The provider refused the requested model for this key.",
        hint: "Pick another model in the request settings.",
      };
    case "PROVIDER_QUOTA_EXCEEDED":
      return {
        ...base,
        providerUnusable: true,
        title: "No budget or quota left on this key.",
        message: serverMessage ?? "The provider refused the request: this key has no budget left.",
        hint: "Pick another provider, or add your own key in Settings.",
      };
    case "PROVIDER_NOT_CONFIGURED":
      return {
        ...base,
        providerUnusable: true,
        title: "The provider refused the key.",
        message: serverMessage ?? "The provider is not set up correctly on this server.",
        hint: "Pick another provider, or add your own key in Settings.",
      };
    case "DASHBOARD_BUDGET_EXCEEDED":
      return {
        ...base,
        title: "Today's house allowance is used up.",
        message: serverMessage ?? "The server's daily budget for you is spent.",
        hint: "Add your own key in Settings to keep going; your own keys are not budgeted.",
      };
    case "UPSTREAM_RATE_LIMITED":
      return {
        ...base,
        title: "The provider is rate limiting this server.",
        message: serverMessage ?? "Too many requests right now.",
        hint: "Retry in a moment, or pick another provider.",
      };
    case "REQUEST_TIMEOUT":
      return {
        ...base,
        title: "The request timed out.",
        message: serverMessage ?? "The provider took too long to answer.",
        hint: "Retry, or pick a faster model.",
      };
    case "DASHBOARD_ENDPOINT_REFUSED":
      return {
        ...base,
        providerUnusable: true,
        title: "This endpoint cannot be used.",
        message: serverMessage ?? "Its base URL is not allowed.",
        hint: "Edit the endpoint in Settings, or pick another provider.",
      };
    case "DASHBOARD_NOT_FOUND":
      return {
        ...base,
        providerUnusable: true,
        title: "That provider is not available.",
        message: serverMessage ?? "It is not one of yours, or it was removed.",
        hint: "Pick another provider in the request settings.",
      };
    case "DASHBOARD_VALIDATION":
    case "VALIDATION_ERROR":
      return {
        ...base,
        title: "The request was not accepted.",
        message: serverMessage ?? "A setting is not valid.",
        hint: "Check the request settings.",
      };
    case "DASHBOARD_UNAUTHENTICATED":
      return {
        ...base,
        title: "Your session ended.",
        message: "Sign in again to keep chatting.",
      };
    case "NETWORK":
    case "STREAM":
      return {
        ...base,
        title: "The connection to the server dropped.",
        message: "The reply did not finish arriving.",
        hint: "Check your connection and retry.",
      };
    default:
      return {
        ...base,
        title: "The server could not complete this turn.",
        message:
          serverMessage ??
          "Something failed on the server; the details are in its log under this request.",
        hint: "Retry, or pick another provider or model in the request settings.",
      };
  }
}

export type ChatTransportOptions = {
  /** Read at send time, so a changed control applies to the next turn. */
  settings: () => ChatSettings;
  /** Every failure of a turn, already described for a person. */
  onFailure?: (failure: ChatFailure) => void;
  /** Called for every non-text event so the surface can render tool activity and usage. */
  onEvent?: (event: ChatTurnEvent) => void;
  /** Files attached to the next message, as data URLs or server paths. */
  attachments?: () => ChatAttachments;
};

const STREAM_PATH = "/api/agent/stream";

export function newSessionId(): string {
  return `dash-${crypto.randomUUID()}`;
}

/** Build a `ChatTransport` for the library's `ChatController`. */
export function createAgentStreamTransport(options: ChatTransportOptions): ChatTransport {
  return async (input: ChatTransportInput, handlers: ChatStreamHandlers): Promise<void> => {
    const settings = options.settings();
    const attachments = options.attachments?.() ?? {};
    const sessionId = input.sessionId ?? newSessionId();

    const body = buildStreamBody(input.message, settings, attachments, sessionId);
    const fail = (error: ChatError): void => {
      const failure = describeChatFailure(error);
      options.onFailure?.(failure);
      handlers.onError?.({ code: failure.code, message: `${failure.title} ${failure.message}` });
    };
    const eventHandlers: ChatStreamHandlers = { ...handlers, onError: fail };

    let response: Response;
    try {
      response = await fetch(STREAM_PATH, {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json", Accept: "text/event-stream" },
        body: JSON.stringify(body),
        signal: input.signal,
      });
    } catch (error) {
      if (!input.signal.aborted) fail(toChatError(error, "NETWORK"));
      return;
    }

    if (!response.ok || !response.body) {
      const text = await response.text().catch(() => "");
      let error: ChatError = { code: `HTTP_${response.status}`, message: "" };
      try {
        const parsed = JSON.parse(text) as { error?: ChatError };
        if (parsed.error?.message)
          error = { code: parsed.error.code ?? error.code, message: parsed.error.message };
      } catch {
        /* non-JSON error body */
      }
      fail(error);
      return;
    }

    try {
      for await (const frame of sseFrames(response.body, input.signal)) {
        if (frame === "[DONE]") break;
        let event: Record<string, unknown>;
        try {
          event = JSON.parse(frame) as Record<string, unknown>;
        } catch {
          continue;
        }
        handleEvent(event, eventHandlers, options.onEvent);
      }
    } catch (error) {
      if (!input.signal.aborted) fail(toChatError(error, "STREAM"));
      return;
    }
    if (!input.signal.aborted) {
      handlers.onToolStatus?.(null);
      handlers.onDone?.({ sessionId });
    }
  };
}

/** Largest single attachment the composer takes; the server's own default cap is 50 MB. */
export const MAX_ATTACHMENT_BYTES = 20 * 1024 * 1024;
export const MAX_ATTACHMENTS = 10;

/** Reads picked files as data URLs, split the way the route's `input` wants them. */
export async function readAttachments(files: File[]): Promise<ChatAttachments> {
  const images: string[] = [];
  const others: string[] = [];
  for (const file of files) {
    const url = await readDataUrl(file);
    (file.type.startsWith("image/") ? images : others).push(url);
  }
  return {
    ...(images.length ? { images } : {}),
    ...(others.length ? { files: others } : {}),
  };
}

function readDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error ?? new Error(`Couldn't read ${file.name}`));
    reader.readAsDataURL(file);
  });
}

function toChatError(error: unknown, code: string): ChatError {
  return { code, message: error instanceof Error ? error.message : "The request failed" };
}

function handleEvent(
  event: Record<string, unknown>,
  handlers: ChatStreamHandlers,
  onEvent?: (e: ChatTurnEvent) => void,
): void {
  const type = typeof event.type === "string" ? event.type : "";
  switch (type) {
    case "text":
    case "text-delta": {
      const content =
        typeof event.content === "string"
          ? event.content
          : typeof event.delta === "string"
            ? event.delta
            : "";
      if (content) handlers.onText(content);
      return;
    }
    case "error": {
      const err = (event.error ?? {}) as { code?: string; message?: string };
      handlers.onError?.({
        code: err.code ?? "STREAM_ERROR",
        message: err.message ?? "The stream failed",
      });
      return;
    }
    case "tool-call":
    case "tool_call": {
      const name = String(event.toolName ?? event.name ?? "tool");
      handlers.onToolStatus?.({ label: `Running ${name}…` });
      onEvent?.({
        kind: "tool-call",
        name,
        args: event.args ?? event.arguments,
        id: typeof event.toolCallId === "string" ? event.toolCallId : undefined,
      });
      return;
    }
    case "tool-result":
    case "tool_result": {
      const name = String(event.toolName ?? event.name ?? "tool");
      handlers.onToolStatus?.(null);
      onEvent?.({
        kind: "tool-result",
        name,
        result: event.result,
        id: typeof event.toolCallId === "string" ? event.toolCallId : undefined,
        error: typeof event.error === "string" ? event.error : undefined,
      });
      return;
    }
    case "finish": {
      const usage = (event.usage ?? (event.data as { usage?: unknown } | undefined)?.usage) as
        { input?: number; output?: number; total?: number } | undefined;
      if (usage) onEvent?.({ kind: "usage", ...usage });
      return;
    }
    case "text-start":
    case "text-end":
      return;
    default:
      onEvent?.({ kind: "metadata", data: event });
  }
}

/** Yields the `data:` payload of each SSE event (multi-line data joined with \n). */
async function* sseFrames(
  body: ReadableStream<Uint8Array>,
  signal: AbortSignal,
): AsyncGenerator<string> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  try {
    while (!signal.aborted) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let sep: number;
      while ((sep = buffer.search(/\r?\n\r?\n/)) !== -1) {
        const raw = buffer.slice(0, sep);
        buffer = buffer.slice(sep).replace(/^\r?\n\r?\n/, "");
        const data = raw
          .split(/\r?\n/)
          .filter((line) => line.startsWith("data:"))
          .map((line) => line.slice(5).replace(/^ /, ""))
          .join("\n");
        if (data) yield data;
      }
    }
  } finally {
    reader.releaseLock();
  }
}
