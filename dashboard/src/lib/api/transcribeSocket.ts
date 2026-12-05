/**
 * The transcribe WebSocket client — `neurolink.transcribeStream()` over a socket, as the server's
 * `attachTranscribeWebSocket` (src/lib/server/websocket/transcribeWebSocket.ts) speaks it.
 *
 * Protocol, one transcription per connection:
 * 1. First frame TEXT: the JSON config (`DashboardTranscribeStreamConfig` — `provider`, `model`,
 *    `language`, `dictionary`, `correction`, `fallback`, `output`, `mode`, `streaming.sampleRate`).
 * 2. Then BINARY frames of PCM16LE mono at `streaming.sampleRate` (16 kHz here; 100 ms per frame).
 * 3. TEXT `{"type":"end"}` ends the audio; the server flushes the last utterance, corrects it and
 *    closes with 1000. TEXT `{"type":"output","languages":[…]}` changes the output languages from
 *    the next utterance on. Any other text frame ends the audio too.
 * Down: one TEXT frame per `TranscribeStreamEvent` (`interim` / `language` / `final` / `correcting`
 * / `corrected` / `output` / `silence`), plus `error` before a 1008 (bad config), 1009 (backlog),
 * 1011 (engine failed) or 1013 (server busy) close.
 *
 * Auth: a browser cannot set headers, so the server key rides as the subprotocol
 * `neurolink-api-key.<key>` offered next to `neurolink`; the server selects `neurolink` and never
 * echoes the key. In production the session cookie is sent with the upgrade and no key is needed.
 *
 * No runes in here: the class reports through plain callbacks so a `.svelte.ts` store can own the state.
 */
import type { DashboardTranscribeStreamConfig, DashboardTranscribeStreamEvent } from "@nl-types";
import { TRANSCRIBE_STREAM_PATH, voiceDevToken } from "./voice";

/**
 * What a Vaani server adds to the stream: `corrected.formatted` (the utterance written for the
 * target app, `insert` being exactly what to type) and one `document` after the last `corrected`
 * (the whole dictation written by meaning). A server without `correction.format` sends neither.
 */
export type VoiceFormatted = {
  text?: string;
  join?: string;
  insert?: string;
  commands?: Array<{ applied?: boolean }>;
};

export type VoiceStreamEvent =
  | Exclude<DashboardTranscribeStreamEvent, { type: "corrected" }>
  | (Extract<DashboardTranscribeStreamEvent, { type: "corrected" }> & {
      formatted?: VoiceFormatted;
    })
  | { type: "document"; text: string; changed?: boolean };

export type TranscribeSocketHandlers = {
  onevent: (event: VoiceStreamEvent) => void;
  onopen?: () => void;
  /** `clean` is true when the server closed with 1000/1005 after an `end`. */
  onclose?: (code: number, reason: string, clean: boolean) => void;
  /** The upgrade itself failed (server unreachable, 401, 403, 503); `onclose` follows. */
  onerror?: () => void;
};

export const STREAM_SAMPLE_RATE = 16_000;
/** Audio kept after sending (as Int16), so each finished sentence can be played back: 10 minutes. */
const KEEP_SAMPLES = 600 * STREAM_SAMPLE_RATE;
/** How long to wait for the server's final events after `end` before closing locally. */
const END_GRACE_MS = 30_000;

function streamUrl(): string {
  const base = `${location.protocol === "https:" ? "wss" : "ws"}://${location.host}`;
  return `${base}${TRANSCRIBE_STREAM_PATH}`;
}

export class TranscribeSocket {
  private readonly _ws: WebSocket;
  private readonly _handlers: TranscribeSocketHandlers;
  private readonly _config: DashboardTranscribeStreamConfig;
  private _queue: ArrayBuffer[] = [];
  private _ended = false;
  private _opened = false;
  private _closeTimer = 0;
  private readonly _sent: Int16Array[] = [];
  private _sentLength = 0;
  private _sentFrom = 0;

  constructor(config: DashboardTranscribeStreamConfig, handlers: TranscribeSocketHandlers) {
    this._config = {
      ...config,
      streaming: { sampleRate: STREAM_SAMPLE_RATE, ...config.streaming },
    };
    this._handlers = handlers;
    const token = voiceDevToken();
    const protocols = token ? ["neurolink", `neurolink-api-key.${token}`] : ["neurolink"];
    this._ws = new WebSocket(streamUrl(), protocols);
    this._ws.binaryType = "arraybuffer";
    this._ws.onopen = () => {
      this._opened = true;
      this._ws.send(JSON.stringify(this._config));
      for (const frame of this._queue) this._ws.send(frame);
      this._queue = [];
      if (this._ended) this._ws.send(JSON.stringify({ type: "end" }));
      this._handlers.onopen?.();
    };
    this._ws.onmessage = (message: MessageEvent<unknown>) => {
      if (typeof message.data !== "string") return;
      let event: VoiceStreamEvent;
      try {
        event = JSON.parse(message.data) as VoiceStreamEvent;
      } catch {
        return;
      }
      if (event && typeof event === "object" && typeof event.type === "string") {
        this._handlers.onevent(event);
      }
    };
    this._ws.onerror = () => this._handlers.onerror?.();
    this._ws.onclose = (event: CloseEvent) => {
      clearTimeout(this._closeTimer);
      const clean = this._ended && (event.code === 1000 || event.code === 1005);
      this._handlers.onclose?.(event.code, event.reason, clean);
    };
  }

  /** `true` while the socket can still take audio. */
  get active(): boolean {
    return !this._ended && this._ws.readyState < WebSocket.CLOSING;
  }

  get opened(): boolean {
    return this._opened;
  }

  /** The transport's own outgoing buffer, for a file sender that must pace itself. */
  get bufferedAmount(): number {
    return this._ws.bufferedAmount;
  }

  /** Sends one PCM16LE frame; frames queued before the upgrade completes go out right after the config. */
  sendPcm(frame: Int16Array): void {
    if (this._ended) return;
    const buffer = frame.buffer.slice(
      frame.byteOffset,
      frame.byteOffset + frame.byteLength,
    ) as ArrayBuffer;
    if (this._ws.readyState === WebSocket.OPEN) this._ws.send(buffer);
    else if (this._ws.readyState === WebSocket.CONNECTING) this._queue.push(buffer);
    else return;
    this._sent.push(frame);
    this._sentLength += frame.length;
    while (this._sentLength - this._sentFrom > KEEP_SAMPLES && this._sent.length > 1) {
      this._sentFrom += this._sent.shift()!.length;
    }
  }

  /** Changes the output languages from the next utterance on. */
  setOutputLanguages(languages: string[]): void {
    if (this._ws.readyState === WebSocket.OPEN) {
      this._ws.send(JSON.stringify({ type: "output", languages }));
    }
  }

  /** Ends the audio: the server finalises and corrects what is left, then closes with 1000. */
  end(): void {
    if (this._ended) return;
    this._ended = true;
    if (this._ws.readyState === WebSocket.OPEN) {
      this._ws.send(JSON.stringify({ type: "end" }));
    } else if (this._ws.readyState !== WebSocket.CONNECTING) {
      return;
    }
    this._closeTimer = window.setTimeout(() => {
      if (this._ws.readyState < WebSocket.CLOSING) this._ws.close(1000, "end timeout");
    }, END_GRACE_MS);
  }

  /** Drops the connection at once (cancel), without waiting for the server's final events. */
  close(reason = "cancelled"): void {
    this._ended = true;
    clearTimeout(this._closeTimer);
    if (this._ws.readyState < WebSocket.CLOSING) this._ws.close(1000, reason);
  }

  /**
   * The audio sent between two offsets (seconds from the first frame), as a 16 kHz WAV, so a
   * sentence's card can play what the engine heard. `null` when that stretch has been dropped.
   */
  audioBetween(startSeconds: number, endSeconds: number): Blob | null {
    const a = Math.max(Math.round(startSeconds * STREAM_SAMPLE_RATE), this._sentFrom);
    const b = Math.min(Math.round(endSeconds * STREAM_SAMPLE_RATE), this._sentLength);
    if (!(b > a)) return null;
    const out = new Int16Array(b - a);
    let position = this._sentFrom;
    for (const chunk of this._sent) {
      const lo = Math.max(a, position);
      const hi = Math.min(b, position + chunk.length);
      for (let i = lo; i < hi; i++) out[i - a] = chunk[i - position]!;
      position += chunk.length;
      if (position >= b) break;
    }
    return pcm16ToWav(out, STREAM_SAMPLE_RATE);
  }
}

/** A 16-bit mono WAV around PCM16LE samples. */
export function pcm16ToWav(samples: Int16Array, sampleRate: number): Blob {
  const view = new DataView(new ArrayBuffer(44 + samples.length * 2));
  const ascii = (offset: number, text: string): void => {
    for (let i = 0; i < text.length; i++) view.setUint8(offset + i, text.charCodeAt(i));
  };
  ascii(0, "RIFF");
  view.setUint32(4, 36 + samples.length * 2, true);
  ascii(8, "WAVE");
  ascii(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  ascii(36, "data");
  view.setUint32(40, samples.length * 2, true);
  for (let i = 0, o = 44; i < samples.length; i++, o += 2) view.setInt16(o, samples[i]!, true);
  return new Blob([view], { type: "audio/wav" });
}
