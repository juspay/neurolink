/**
 * Langfuse export for the STT evaluation collector.
 *
 * Configured only by the server's environment, never by a request or a route
 * option: where evaluation data goes is the operator's decision.
 *
 *   NEUROLINK_STT_EVAL_LANGFUSE_PUBLIC_KEY / _SECRET_KEY   both required
 *   NEUROLINK_STT_EVAL_LANGFUSE_BASE_URL                   default https://cloud.langfuse.com
 *   NEUROLINK_STT_EVAL_LANGFUSE_ENVIRONMENT                optional
 *
 * These are separate from NeuroLink's own `LANGFUSE_*` keys so evaluations
 * land in a project of their own. Each call is one trace (`stt-eval`) whose
 * input is the primary STT's transcript and whose output is the shadow's, so
 * the trace list reads as a side-by-side comparison; each segment is one
 * event under it, and the disagreement figures are scores on the trace.
 * Every call both sides transcribed is also an item of a Langfuse dataset,
 * `STT eval: <primary> vs <shadow>`, whose expected output is the primary's
 * transcript, and the call's trace is linked into the run named after the
 * shadow model: Langfuse's dataset-run view then lists reference against
 * shadow, call by call, with the scores, behind Langfuse's own login. A dataset item is
 * upserted by its stable id; a run link is made once, on the call's final
 * batch, since Langfuse adds a new link on every request.
 *
 * A call where one side wrote nothing is a failure, not a disagreement: it gets
 * `stt_shadow_missing` / `stt_primary_missing` = 1 and no disagreement
 * scores. Ids are derived from the call and segment ids, so a resent batch
 * updates what it sent before instead of duplicating it. An export never
 * fails or delays the batch that caused it: it runs in the background, in
 * order, and a failure is logged.
 */
import { createHash, randomUUID } from "node:crypto";
import type {
  DashboardSttEventClient,
  DashboardSttEventOwner,
  DashboardSttEventRecord,
  ServerSTTEvalBatchRequest,
  ServerSTTEvalLangfuseConfig,
  ServerSTTEvalLangfuseEvent,
  ServerSTTEvalReport,
} from "../../types/index.js";
import { logger } from "../../utils/logger.js";

const DEFAULT_BASE_URL = "https://cloud.langfuse.com";
const REQUEST_TIMEOUT_MS = 15_000;
/** Events per ingestion request, well under Langfuse's request-size limit. */
const EVENTS_PER_REQUEST = 500;

/** The export configuration from the environment, or `undefined` when it is not set up. */
export function sttEvalLangfuseConfigFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): ServerSTTEvalLangfuseConfig | undefined {
  const publicKey = env.NEUROLINK_STT_EVAL_LANGFUSE_PUBLIC_KEY?.trim();
  const secretKey = env.NEUROLINK_STT_EVAL_LANGFUSE_SECRET_KEY?.trim();
  if (!publicKey || !secretKey) {
    return undefined;
  }
  const environment = env.NEUROLINK_STT_EVAL_LANGFUSE_ENVIRONMENT?.trim();
  return {
    publicKey,
    secretKey,
    baseUrl: (
      env.NEUROLINK_STT_EVAL_LANGFUSE_BASE_URL?.trim() || DEFAULT_BASE_URL
    ).replace(/\/+$/u, ""),
    ...(environment ? { environment } : {}),
  };
}

export class STTEvalLangfuseExporter {
  private readonly _config: ServerSTTEvalLangfuseConfig;
  private _tail: Promise<void> = Promise.resolve();
  /** Datasets created by this process. */
  private readonly _datasets = new Set<string>();
  /** Calls already linked into their dataset run by this process. */
  private readonly _linked = new Set<string>();

  constructor(config: ServerSTTEvalLangfuseConfig) {
    this._config = config;
  }

  /** Queues one batch (and the call's comparison after it) for export. Never throws. */
  export(
    batch: ServerSTTEvalBatchRequest,
    report: ServerSTTEvalReport | undefined,
  ): Promise<void> {
    const events = this._eventsFor(batch, report);
    this._tail = this._tail
      .then(() => this._send(batch.call_id, events))
      .then(() => this._linkToDataset(batch, report));
    return this._tail;
  }

  /**
   * Queue app events: each one becomes an event under the `stt-eval` trace of
   * its `call_id` when `hasCall` says that call was collected, else under one
   * trace per install (`stt-app-events`). Only the event's type and data go
   * out (the route has already refused dictated text). Never throws.
   */
  exportAppEvents(
    client: DashboardSttEventClient,
    owner: DashboardSttEventOwner,
    events: readonly DashboardSttEventRecord[],
    hasCall: (callId: string) => boolean,
  ): Promise<void> {
    const now = new Date().toISOString();
    const env = this._config.environment
      ? { environment: this._config.environment }
      : {};
    const batch: ServerSTTEvalLangfuseEvent[] = [];
    const installTrace = idFor("install-trace", client.install_id);
    let installTraceNeeded = false;
    for (const event of events) {
      const onCall = event.call_id !== undefined && hasCall(event.call_id);
      const traceId = onCall
        ? idFor("trace", event.call_id ?? "")
        : installTrace;
      installTraceNeeded ||= !onCall;
      batch.push({
        id: randomUUID(),
        timestamp: now,
        type: "event-create",
        body: {
          id: idFor("app-event", `${owner.userId}\u0000${event.id}`),
          traceId,
          name: `app:${event.type}`,
          startTime: isoFromSeconds(event.ts),
          metadata: {
            event_id: event.id,
            type: event.type,
            call_id: event.call_id ?? null,
            install_id: client.install_id,
            client: {
              name: client.name,
              version: client.version,
              os: client.os,
            },
            data: event.data,
          },
          ...env,
        },
      });
    }
    if (installTraceNeeded) {
      batch.unshift({
        id: randomUUID(),
        timestamp: now,
        type: "trace-create",
        body: {
          id: installTrace,
          name: "stt-app-events",
          sessionId: client.install_id,
          userId: owner.userId,
          tags: ["stt-app-events", client.name],
          metadata: {
            install_id: client.install_id,
            client: {
              name: client.name,
              version: client.version,
              os: client.os,
            },
          },
          ...env,
        },
      });
    }
    this._tail = this._tail.then(() =>
      this._send(`install:${client.install_id}`, batch),
    );
    return this._tail;
  }

  /** Resolves once every export queued so far has been attempted. */
  flush(): Promise<void> {
    return this._tail;
  }

  private _eventsFor(
    batch: ServerSTTEvalBatchRequest,
    report: ServerSTTEvalReport | undefined,
  ): ServerSTTEvalLangfuseEvent[] {
    const now = new Date().toISOString();
    const traceId = idFor("trace", batch.call_id);
    const env = this._config.environment
      ? { environment: this._config.environment }
      : {};
    const event = (
      type: ServerSTTEvalLangfuseEvent["type"],
      body: Record<string, unknown>,
    ): ServerSTTEvalLangfuseEvent => ({
      id: randomUUID(),
      timestamp: now,
      type,
      body: { ...body, ...env },
    });
    const transcripts = report?.segment_list
      ? {
          primary: transcriptOf(report.segment_list, "primary"),
          shadow: transcriptOf(report.segment_list, "shadow"),
        }
      : undefined;
    // A side named "none" was never run: nothing to compare, and no failure.
    const compares =
      batch.models.primary !== "none" && batch.models.shadow !== "none";
    const missing =
      transcripts && compares
        ? {
            primary: transcripts.primary.trim() === "",
            shadow: transcripts.shadow.trim() === "",
          }
        : undefined;
    const pair = `${batch.models.primary} vs ${batch.models.shadow}`;
    const events: ServerSTTEvalLangfuseEvent[] = [
      event("trace-create", {
        id: traceId,
        name: "stt-eval",
        sessionId: batch.call_id,
        // Primary in, shadow out, each under its model's name, so the trace
        // list reads {"<primary>": "…"} → {"<shadow>": "…"}.
        ...(transcripts
          ? {
              input: { [batch.models.primary]: transcripts.primary },
              output: { [batch.models.shadow]: transcripts.shadow },
            }
          : {}),
        tags: [
          "stt-eval",
          batch.models.primary,
          batch.models.shadow,
          pair,
          ...(compares ? [] : ["no-comparison"]),
          ...(missing?.shadow ? ["shadow-empty"] : []),
          ...(missing?.primary ? ["primary-empty"] : []),
        ],
        metadata: {
          call_id: batch.call_id,
          room: batch.room ?? null,
          models: batch.models,
          final: report?.final ?? batch.final === true,
          batches: report?.batches,
          segments: report?.segments,
          speakers: report?.speakers,
        },
      }),
    ];
    for (const segment of batch.segments) {
      // `start_time` is seconds into the call for most senders, not a clock
      // time; read as one it dates the event 1970, and Langfuse accepts such
      // an event and then never stores it.
      const start = absoluteSeconds(segment.start_time, segment.received_at);
      events.push(
        event("event-create", {
          // Langfuse keeps an observation's first version, so this id kind
          // changes whenever segment timestamps are computed differently.
          id: idFor("segment-v2", `${batch.call_id}\u0000${segment.id}`),
          traceId,
          name: `${segment.source}:${segment.participant_name || segment.participant_identity}`,
          startTime: isoFromSeconds(start),
          output: segment.text,
          metadata: {
            segment_id: segment.id,
            source: segment.source,
            model: segment.model,
            participant_identity: segment.participant_identity,
            participant_name: segment.participant_name ?? null,
            language: segment.language ?? null,
            start_time: segment.start_time ?? null,
            end_time: segment.end_time ?? null,
            received_at: segment.received_at,
          },
        }),
      );
    }
    if (report) {
      const score = (
        key: string,
        name: string,
        value: number | null,
        extra: Record<string, unknown> = {},
      ): void => {
        if (value === null) {
          return;
        }
        events.push(
          event("score-create", {
            id: idFor("score", `${batch.call_id}\u0000${key}`),
            traceId,
            name,
            value,
            dataType: "NUMERIC",
            comment: pair,
            ...extra,
          }),
        );
      };
      if (missing) {
        // 1 or 0 on every call, so their average is the failure rate.
        score("shadow-missing", "stt_shadow_missing", missing.shadow ? 1 : 0);
        score(
          "primary-missing",
          "stt_primary_missing",
          missing.primary ? 1 : 0,
        );
      }
      if (!compares || missing?.shadow || missing?.primary) {
        // A side that was not run, or wrote nothing: no wording to compare.
        return events;
      }
      score("overall", "stt_disagreement", report.overall.disagreement);
      score(
        "overall-phonetic",
        "stt_phonetic_disagreement",
        report.overall.phonetic_disagreement,
      );
      for (const speaker of report.speakers_compared) {
        const who = {
          comment: speaker.participant_name,
          metadata: {
            participant_identity: speaker.participant_identity,
            primary: speaker.primary,
            shadow: speaker.shadow,
            method: speaker.method,
          },
        };
        score(
          `speaker\u0000${speaker.participant_identity}`,
          "stt_speaker_disagreement",
          speaker.disagreement,
          who,
        );
        score(
          `speaker-phonetic\u0000${speaker.participant_identity}`,
          "stt_speaker_phonetic_disagreement",
          speaker.phonetic_disagreement,
          who,
        );
      }
    }
    return events;
  }

  /**
   * The call as a dataset item (expected output: the reference transcript)
   * linked to the call's trace in the run named after the shadow model. Only a final,
   * compared call, and a run link only once. Never throws.
   */
  private async _linkToDataset(
    batch: ServerSTTEvalBatchRequest,
    report: ServerSTTEvalReport | undefined,
  ): Promise<void> {
    const { primary, shadow } = batch.models;
    if (
      !report?.final ||
      !report.segment_list ||
      primary === "none" ||
      shadow === "none" ||
      this._linked.has(batch.call_id)
    ) {
      return;
    }
    const reference = transcriptOf(report.segment_list, "primary");
    const shadowText = transcriptOf(report.segment_list, "shadow");
    if (!reference.trim() || !shadowText.trim()) {
      return;
    }
    const dataset = `STT eval: ${primary} vs ${shadow}`;
    const itemId = idFor("dataset-item", batch.call_id);
    try {
      if (!this._datasets.has(dataset)) {
        await this._post("/api/public/v2/datasets", {
          name: dataset,
          description: `Each item is one dictation. Expected output: the transcript ${primary} produced (the reference the user saw). Run "${shadow}": the shadow transcript, run alongside. Scores on each run item: stt_disagreement (share of words that differ, case and punctuation ignored) and stt_phonetic_disagreement.`,
        });
        this._datasets.add(dataset);
      }
      await this._post("/api/public/dataset-items", {
        datasetName: dataset,
        id: itemId,
        input: { call_id: batch.call_id, room: report.room ?? null },
        expectedOutput: { [primary]: reference },
        metadata: { room: report.room ?? null, models: batch.models },
        sourceTraceId: idFor("trace", batch.call_id),
      });
      await this._post("/api/public/dataset-run-items", {
        runName: shadow,
        runDescription: `${shadow} (shadow) against ${primary} (the reference)`,
        datasetItemId: itemId,
        traceId: idFor("trace", batch.call_id),
      });
      this._linked.add(batch.call_id);
    } catch (error) {
      logger.warn("[stt-eval] Langfuse dataset link failed", {
        callId: batch.call_id,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private async _post(path: string, body: unknown): Promise<void> {
    const response = await fetch(`${this._config.baseUrl}${path}`, {
      method: "POST",
      headers: {
        authorization: `Basic ${Buffer.from(
          `${this._config.publicKey}:${this._config.secretKey}`,
        ).toString("base64")}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!response.ok) {
      throw new Error(`${path} answered ${response.status}`);
    }
  }

  private async _send(
    callId: string,
    events: ServerSTTEvalLangfuseEvent[],
  ): Promise<void> {
    const auth = Buffer.from(
      `${this._config.publicKey}:${this._config.secretKey}`,
    ).toString("base64");
    for (let i = 0; i < events.length; i += EVENTS_PER_REQUEST) {
      try {
        const response = await fetch(
          `${this._config.baseUrl}/api/public/ingestion`,
          {
            method: "POST",
            headers: {
              authorization: `Basic ${auth}`,
              "content-type": "application/json",
            },
            body: JSON.stringify({
              batch: events.slice(i, i + EVENTS_PER_REQUEST),
            }),
            signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
          },
        );
        // 207 carries per-event results; anything in `errors` was refused.
        const result = (await response.json().catch(() => ({}))) as {
          errors?: unknown[];
        };
        const refused = Array.isArray(result.errors) ? result.errors.length : 0;
        if (!response.ok || refused > 0) {
          logger.warn("[stt-eval] Langfuse export incomplete", {
            callId,
            status: response.status,
            refused,
          });
        }
      } catch (error) {
        logger.warn("[stt-eval] Langfuse export failed", {
          callId,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  }
}

/** The id of a call's `stt-eval` trace in Langfuse (for links into Langfuse). */
export function sttEvalTraceIdFor(callId: string): string {
  return idFor("trace", callId);
}

/** A stable 32-hex id, so a resend upserts the same Langfuse object. */
function idFor(kind: string, key: string): string {
  return createHash("sha256")
    .update(`${kind}\u0000${key}`)
    .digest("hex")
    .slice(0, 32);
}

/** One side's transcript of the whole call, in time order, a speaker label on each line when there are several. */
function transcriptOf(
  segments: NonNullable<ServerSTTEvalReport["segment_list"]>,
  source: "primary" | "shadow",
): string {
  const own = segments.filter((s) => s.source === source && s.text.trim());
  const speakers = new Set(own.map((s) => s.participant_identity));
  return own
    .map((s) =>
      speakers.size > 1
        ? `${s.participant_name || s.participant_identity}: ${s.text.trim()}`
        : s.text.trim(),
    )
    .join(speakers.size > 1 ? "\n" : " ");
}

/** A clock time in seconds: `start_time` when it is one, else when the segment arrived. */
function absoluteSeconds(
  start: number | null | undefined,
  receivedAt: number,
): number {
  // Anything before 2001 is an offset into the call, not a clock time.
  return typeof start === "number" && start > 1_000_000_000
    ? start
    : receivedAt;
}

function isoFromSeconds(seconds: number): string {
  return new Date(seconds * 1000).toISOString();
}
