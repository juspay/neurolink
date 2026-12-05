/**
 * The Langfuse project the STT evaluation collector exports to
 * (`NEUROLINK_STT_EVAL_LANGFUSE_*`, see voice/eval/sttEvalLangfuse.ts). The
 * analytics routes only link into it: each evaluated call is a trace whose id
 * is derived from the call id, so a link needs no lookup beyond the project
 * id, which comes from `NEUROLINK_STT_EVAL_LANGFUSE_PROJECT_ID` or, once, from
 * Langfuse's public API with the configured keys.
 */

import type { ServerEvalTracesConfig } from "../../types/index.js";
import {
  sttEvalLangfuseConfigFromEnv,
  sttEvalTraceIdFor,
} from "../../voice/eval/sttEvalLangfuse.js";

const LOOKUP_TIMEOUT_MS = 8_000;
/** A failed lookup is retried after this long. */
const RETRY_AFTER_MS = 5 * 60_000;

export class DashboardEvalTraces {
  readonly config: ServerEvalTracesConfig;
  private _projectId: Promise<string | undefined> | undefined;
  private _failedAt = 0;

  constructor(config: ServerEvalTracesConfig) {
    this.config = config;
  }

  static fromEnv(
    env: NodeJS.ProcessEnv = process.env,
  ): DashboardEvalTraces | undefined {
    const langfuse = sttEvalLangfuseConfigFromEnv(env);
    if (!langfuse) {
      return undefined;
    }
    const projectId = env.NEUROLINK_STT_EVAL_LANGFUSE_PROJECT_ID?.trim();
    return new DashboardEvalTraces({
      baseUrl: langfuse.baseUrl,
      publicKey: langfuse.publicKey,
      secretKey: langfuse.secretKey,
      ...(projectId ? { projectId } : {}),
    });
  }

  /** The project id, or undefined when it is neither configured nor readable. Never throws. */
  projectId(): Promise<string | undefined> {
    if (this.config.projectId) {
      return Promise.resolve(this.config.projectId);
    }
    if (
      this._projectId &&
      !(this._failedAt && Date.now() - this._failedAt > RETRY_AFTER_MS)
    ) {
      return this._projectId;
    }
    this._failedAt = 0;
    this._projectId = this._lookup().then((id) => {
      if (!id) {
        this._failedAt = Date.now();
      }
      return id;
    });
    return this._projectId;
  }

  /** The project's traces list, or the instance root without a project id. */
  async projectUrl(): Promise<string> {
    const id = await this.projectId();
    return id
      ? `${this.config.baseUrl}/project/${encodeURIComponent(id)}/traces`
      : this.config.baseUrl;
  }

  /** The evaluation trace of one call. Without a project id, Langfuse's own `/trace/<id>` redirect. */
  async callUrl(callId: string): Promise<string> {
    const traceId = sttEvalTraceIdFor(callId);
    const id = await this.projectId();
    return id
      ? `${this.config.baseUrl}/project/${encodeURIComponent(id)}/traces/${traceId}`
      : `${this.config.baseUrl}/trace/${traceId}`;
  }

  /** One person's page in the project (their traces and scores). */
  async userUrl(userId: string): Promise<string> {
    const id = await this.projectId();
    return id
      ? `${this.config.baseUrl}/project/${encodeURIComponent(id)}/users/${encodeURIComponent(userId)}`
      : this.config.baseUrl;
  }

  private async _lookup(): Promise<string | undefined> {
    try {
      const auth = Buffer.from(
        `${this.config.publicKey}:${this.config.secretKey}`,
      ).toString("base64");
      const response = await fetch(
        `${this.config.baseUrl}/api/public/projects`,
        {
          headers: { authorization: `Basic ${auth}` },
          signal: AbortSignal.timeout(LOOKUP_TIMEOUT_MS),
        },
      );
      if (!response.ok) {
        await response.arrayBuffer().catch(() => undefined);
        return undefined;
      }
      const body = (await response.json()) as { data?: unknown };
      const first = Array.isArray(body.data) ? body.data[0] : undefined;
      const id =
        typeof first === "object" && first !== null
          ? (first as { id?: unknown }).id
          : undefined;
      return typeof id === "string" && id.length > 0 ? id : undefined;
    } catch {
      return undefined;
    }
  }
}
