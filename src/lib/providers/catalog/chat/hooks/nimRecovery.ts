import type {
  NvidiaNimExtraBody,
  OpenAICompatBuildBodyArgs,
  OpenAICompatChatRequest,
} from "../../../../types/index.js";
import { logger } from "../../../../utils/logger.js";
import { getFieldRejection } from "../../../rules/topicRules.js";

function envInt(key: string): number | undefined {
  const value = process.env[key];
  if (!value) {
    return undefined;
  }
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function envFloat(key: string): number | undefined {
  const value = process.env[key];
  if (!value) {
    return undefined;
  }
  const parsed = Number.parseFloat(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function buildNvidiaNimExtraBody(
  thinkingEnabled: boolean,
  maxTokens: number | undefined,
): NvidiaNimExtraBody {
  const extra: NvidiaNimExtraBody = {};
  const topK = envInt("NVIDIA_NIM_TOP_K");
  if (topK !== undefined && topK !== -1) {
    extra.top_k = topK;
  }
  const minP = envFloat("NVIDIA_NIM_MIN_P");
  if (minP !== undefined && minP !== 0) {
    extra.min_p = minP;
  }
  const repPenalty = envFloat("NVIDIA_NIM_REPETITION_PENALTY");
  if (repPenalty !== undefined && repPenalty !== 1) {
    extra.repetition_penalty = repPenalty;
  }
  const minTokens = envInt("NVIDIA_NIM_MIN_TOKENS");
  if (minTokens !== undefined && minTokens !== 0) {
    extra.min_tokens = minTokens;
  }
  const chatTemplate = process.env.NVIDIA_NIM_CHAT_TEMPLATE;
  if (chatTemplate) {
    extra.chat_template = chatTemplate;
  }
  if (thinkingEnabled) {
    extra.chat_template_kwargs = {
      thinking: true,
      enable_thinking: true,
      ...(maxTokens ? { reasoning_budget: maxTokens } : {}),
    };
  }
  return extra;
}

export function nimExtraBody(
  _modelId: string,
  opts: OpenAICompatBuildBodyArgs["options"],
): OpenAICompatBuildBodyArgs["options"] & Record<string, unknown> {
  // The stream engine passes the full options through this narrower channel.
  const fullOpts = opts as OpenAICompatBuildBodyArgs["options"] &
    Record<string, unknown>;
  const thinkingConfig = fullOpts.thinkingConfig as
    | { thinkingLevel?: string }
    | undefined;
  const level =
    (fullOpts.thinkingLevel as string | undefined) ??
    thinkingConfig?.thinkingLevel;
  const thinkingEnabled = level !== undefined && level !== "minimal";
  const maxTokens =
    typeof fullOpts.maxTokens === "number" ? fullOpts.maxTokens : undefined;
  const extra = buildNvidiaNimExtraBody(thinkingEnabled, maxTokens);
  return Object.keys(extra).length > 0
    ? {
        ...opts,
        extraBody: {
          ...(fullOpts.extraBody as Record<string, unknown> | undefined),
          ...extra,
        },
      }
    : opts;
}

/** An echoed prompt can name a field without rejecting it. */
export function isNimFieldRejection(body: string, field: string): boolean {
  const { keywords, windowChars } = getFieldRejection("nvidia-nim");
  if (!body || !field) {
    return false;
  }
  const lower = body.toLowerCase();
  const fieldLower = field.toLowerCase();
  let idx = lower.indexOf(fieldLower);
  while (idx !== -1) {
    const windowStart = Math.max(0, idx - windowChars);
    const windowEnd = Math.min(
      lower.length,
      idx + fieldLower.length + windowChars,
    );
    const slice = lower.slice(windowStart, windowEnd);
    if (
      !/\w/.test(lower[idx - 1] ?? "") &&
      !/\w/.test(lower[idx + fieldLower.length] ?? "") &&
      keywords.some((kw) => slice.includes(kw))
    ) {
      return true;
    }
    idx = lower.indexOf(fieldLower, idx + fieldLower.length);
  }
  return false;
}

export function stripFieldFromJsonBody(
  body: string,
  field: string,
): string | null {
  try {
    const parsed = JSON.parse(body) as Record<string, unknown>;
    let mutated = false;
    if (field === "chat_template" && "chat_template" in parsed) {
      delete parsed.chat_template;
      mutated = true;
    }
    if (field === "reasoning_budget") {
      const kw = parsed.chat_template_kwargs as
        | Record<string, unknown>
        | undefined;
      if (kw && "reasoning_budget" in kw) {
        delete kw.reasoning_budget;
        mutated = true;
        if (Object.keys(kw).length === 0) {
          delete parsed.chat_template_kwargs;
        }
      }
    }
    if (!mutated) {
      return null;
    }
    return JSON.stringify(parsed);
  } catch {
    return null;
  }
}

/** The shared chat engine owns the one-shot retry and the HTTP status check. */
export function nimStripRejectedField(
  body: OpenAICompatChatRequest,
  error: Error & { statusCode?: number; responseBody?: string },
): OpenAICompatChatRequest | undefined {
  const responseBody = error.responseBody ?? "";
  let serialized = JSON.stringify(body);
  const strippedFields: string[] = [];
  for (const field of getFieldRejection("nvidia-nim").fields) {
    if (isNimFieldRejection(responseBody, field)) {
      const next = stripFieldFromJsonBody(serialized, field);
      if (next !== null) {
        serialized = next;
        strippedFields.push(field);
      }
    }
  }
  if (strippedFields.length === 0) {
    return undefined;
  }
  logger.debug(
    "NVIDIA NIM: 400 rejected request field(s) — retrying once without them",
    {
      strippedFields,
      model: body.model,
      rejection: responseBody.slice(0, 200),
    },
  );
  return JSON.parse(serialized) as OpenAICompatChatRequest;
}
