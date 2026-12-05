/**
 * Whistle in the browser: the Cactus "needle" WASM engine with the Whistle model, running in a
 * Web Worker served from /whistle/ (static/whistle/whistle-worker.js, with needle.js,
 * needle.wasm and whistle.cact copied from models/whistle by scripts/copy-whistle.mjs).
 * Nothing leaves the machine, so this engine works with no server at all.
 *
 * Worker protocol: main → worker `{ id, pcm: Float32Array (16 kHz mono), language?, keywords?,
 * timestamps? }`; worker → main `{ id, ok, text, language, words, chunks, ms, ttft_ms }`, and once
 * `{ ready: true, loadMs }` after the model is in memory (or `{ ready: false, error }`).
 */

export type WhistleWord = { word: string; start: number; end: number; probability?: number };

export type WhistleResult = {
  ok: boolean;
  text?: string;
  language?: string;
  ttft_ms?: number;
  ms: number;
  chunks: number;
  words?: WhistleWord[];
  error?: string;
};

export type WhistleStatus = "off" | "loading" | "ready" | "failed";

type Pending = { resolve: (r: WhistleResult) => void; reject: (e: Error) => void };

type ReadyMessage = { ready: boolean; loadMs?: number; error?: string };
type ResultMessage = WhistleResult & { id: number };

const WORKER_URL = "/whistle/whistle-worker.js";

export class WhistleEngine {
  private _worker: Worker | null = null;
  private _status: WhistleStatus = "off";
  private _detail = "";
  private readonly _pending = new Map<number, Pending>();
  private _seq = 0;
  private readonly _listeners = new Set<(status: WhistleStatus, detail: string) => void>();

  get status(): WhistleStatus {
    return this._status;
  }
  get detail(): string {
    return this._detail;
  }

  onStatus(listener: (status: WhistleStatus, detail: string) => void): () => void {
    this._listeners.add(listener);
    listener(this._status, this._detail);
    return () => this._listeners.delete(listener);
  }

  private _set(status: WhistleStatus, detail: string): void {
    this._status = status;
    this._detail = detail;
    for (const l of this._listeners) l(status, detail);
  }

  /** Starts the worker (and the 17 MB model load) if it is not running; idempotent. */
  start(): void {
    if (this._worker) return;
    this._set("loading", "loading the model…");
    const worker = new Worker(WORKER_URL);
    this._worker = worker;
    worker.onmessage = (e: MessageEvent<ReadyMessage | ResultMessage>) => {
      const m = e.data;
      if ("ready" in m) {
        if (m.ready) this._set("ready", `ready · loaded in ${m.loadMs ?? "?"} ms`);
        else this._set("failed", m.error ?? "failed to load");
        return;
      }
      const pending = this._pending.get(m.id);
      if (!pending) return;
      this._pending.delete(m.id);
      if (m.ok) pending.resolve(m);
      else pending.reject(new Error(m.error ?? "whistle failed"));
    };
    worker.onerror = (e: ErrorEvent) => {
      const message = e.message || "worker failed";
      this._set("failed", message);
      const error = new Error(`whistle worker failed: ${message}`);
      for (const p of this._pending.values()) p.reject(error);
      this._pending.clear();
      worker.terminate();
      this._worker = null;
    };
  }

  /** Transcribes 16 kHz mono Float32 PCM; the buffer is transferred, so pass a copy if it is needed again. */
  transcribe(
    pcm: Float32Array,
    options: { language?: string | null; keywords?: string; timestamps?: boolean } = {},
  ): Promise<WhistleResult> {
    this.start();
    const id = ++this._seq;
    return new Promise((resolve, reject) => {
      this._pending.set(id, { resolve, reject });
      this._worker?.postMessage(
        {
          id,
          pcm,
          language: options.language ?? null,
          keywords: options.keywords ?? "",
          timestamps: options.timestamps ?? true,
        },
        [pcm.buffer],
      );
    });
  }

  stop(): void {
    this._worker?.terminate();
    this._worker = null;
    const error = new Error("whistle stopped");
    for (const p of this._pending.values()) p.reject(error);
    this._pending.clear();
    this._set("off", "");
  }
}

export const whistle = new WhistleEngine();
