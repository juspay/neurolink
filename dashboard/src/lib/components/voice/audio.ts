/**
 * Microphone capture and PCM helpers.
 * The mic is opened once per session: an AudioWorklet tap hands Float32 blocks to a sink, an
 * `AnalyserNode` on the same source drives the orb, and everything is resampled to 16 kHz mono
 * before it leaves the page as PCM16LE.
 */

export const SAMPLE_RATE = 16_000;

export type MicCapture = {
  readonly analyser: AnalyserNode;
  readonly inputRate: number;
  /** Stops the tracks and closes the context; the next start opens the mic afresh. */
  stop: () => Promise<void>;
};

const WORKLET_SOURCE = `class Tap extends AudioWorkletProcessor { process(inputs) { const ch = inputs[0] && inputs[0][0]; if (ch) this.port.postMessage(ch.slice(0)); return true; } } registerProcessor("tap", Tap);`;

/**
 * Opens the microphone and streams Float32 blocks (at the context's rate) to `sink`. Asks for a
 * 16 kHz context first; some browsers refuse a rate that differs from the device's, so the default
 * rate is the fallback and `resampleTo16k` handles the difference.
 */
export async function openMicrophone(sink: (block: Float32Array) => void): Promise<MicCapture> {
  const stream = await navigator.mediaDevices.getUserMedia({
    audio: {
      channelCount: 1,
      echoCancellation: true,
      noiseSuppression: true,
      autoGainControl: true,
    },
  });
  const build = async (rate?: number): Promise<{ ctx: AudioContext; analyser: AnalyserNode }> => {
    const ctx = rate ? new AudioContext({ sampleRate: rate }) : new AudioContext();
    try {
      const source = ctx.createMediaStreamSource(stream);
      const analyser = ctx.createAnalyser();
      analyser.fftSize = 1024;
      analyser.smoothingTimeConstant = 0.6;
      source.connect(analyser);
      let node: AudioNode;
      if (ctx.audioWorklet) {
        const url = URL.createObjectURL(
          new Blob([WORKLET_SOURCE], { type: "application/javascript" }),
        );
        try {
          await ctx.audioWorklet.addModule(url);
        } finally {
          URL.revokeObjectURL(url);
        }
        const worklet = new AudioWorkletNode(ctx, "tap", { numberOfInputs: 1, numberOfOutputs: 1 });
        worklet.port.onmessage = (e: MessageEvent<Float32Array>) => sink(e.data);
        node = worklet;
      } else {
        const processor = ctx.createScriptProcessor(4096, 1, 1);
        processor.onaudioprocess = (e) => sink(e.inputBuffer.getChannelData(0).slice(0));
        node = processor;
      }
      source.connect(node);
      // A worklet with no downstream is garbage-collected in some browsers; a silent gain keeps it alive.
      const silent = ctx.createGain();
      silent.gain.value = 0;
      node.connect(silent);
      silent.connect(ctx.destination);
      return { ctx, analyser };
    } catch (error) {
      void ctx.close().catch(() => {});
      throw error;
    }
  };
  let built: { ctx: AudioContext; analyser: AnalyserNode };
  try {
    try {
      built = await build(SAMPLE_RATE);
    } catch {
      built = await build();
    }
  } catch (error) {
    stream.getTracks().forEach((t) => t.stop());
    throw error;
  }
  if (built.ctx.state === "suspended") await built.ctx.resume();
  return {
    analyser: built.analyser,
    inputRate: built.ctx.sampleRate,
    stop: async () => {
      stream.getTracks().forEach((t) => t.stop());
      await built.ctx.close().catch(() => {});
    },
  };
}

export function rmsOf(block: Float32Array): number {
  let sum = 0;
  for (let i = 0; i < block.length; i++) sum += block[i]! * block[i]!;
  return Math.sqrt(sum / Math.max(1, block.length));
}

/** Linear resampling to 16 kHz; a no-op when the input already is. */
export function resampleTo16k(samples: Float32Array, inputRate: number): Float32Array {
  if (inputRate === SAMPLE_RATE) return samples;
  const ratio = inputRate / SAMPLE_RATE;
  const out = new Float32Array(Math.floor(samples.length / ratio));
  for (let i = 0; i < out.length; i++) {
    const position = i * ratio;
    const i0 = Math.floor(position);
    const i1 = Math.min(i0 + 1, samples.length - 1);
    out[i] = samples[i0]! + (samples[i1]! - samples[i0]!) * (position - i0);
  }
  return out;
}

export function floatToPcm16(samples: Float32Array): Int16Array {
  const out = new Int16Array(samples.length);
  for (let i = 0; i < samples.length; i++) {
    const v = Math.max(-1, Math.min(1, samples[i]!));
    out[i] = v < 0 ? v * 0x8000 : v * 0x7fff;
  }
  return out;
}

export function concatFloat(chunks: Float32Array[]): Float32Array {
  const total = chunks.reduce((n, c) => n + c.length, 0);
  const out = new Float32Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}

/** A 16 kHz mono WAV from Float32 samples. */
export function floatToWav(samples: Float32Array): Blob {
  const pcm = floatToPcm16(samples);
  const view = new DataView(new ArrayBuffer(44 + pcm.length * 2));
  const ascii = (offset: number, text: string): void => {
    for (let i = 0; i < text.length; i++) view.setUint8(offset + i, text.charCodeAt(i));
  };
  ascii(0, "RIFF");
  view.setUint32(4, 36 + pcm.length * 2, true);
  ascii(8, "WAVE");
  ascii(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, SAMPLE_RATE, true);
  view.setUint32(28, SAMPLE_RATE * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  ascii(36, "data");
  view.setUint32(40, pcm.length * 2, true);
  for (let i = 0, o = 44; i < pcm.length; i++, o += 2) view.setInt16(o, pcm[i]!, true);
  return new Blob([view], { type: "audio/wav" });
}

/** Decodes any container the browser can play to 16 kHz mono Float32. */
export async function decodeAudioFile(file: Blob): Promise<Float32Array> {
  const buffer = await new OfflineAudioContext(1, 1, SAMPLE_RATE).decodeAudioData(
    await file.arrayBuffer(),
  );
  const mono = new Float32Array(buffer.length);
  for (let c = 0; c < buffer.numberOfChannels; c++) {
    const data = buffer.getChannelData(c);
    for (let i = 0; i < mono.length; i++) mono[i]! += data[i]! / buffer.numberOfChannels;
  }
  return mono;
}

/** Duration of a playable file in seconds, from its metadata; `null` when the browser cannot read it. */
export function audioDurationOf(file: Blob): Promise<number | null> {
  return new Promise((resolve) => {
    const url = URL.createObjectURL(file);
    const audio = new Audio();
    const done = (value: number | null): void => {
      URL.revokeObjectURL(url);
      resolve(value);
    };
    audio.onloadedmetadata = () => done(Number.isFinite(audio.duration) ? audio.duration : null);
    audio.onerror = () => done(null);
    audio.src = url;
  });
}

/** Plays a Blob once, through the page's default output. */
export function playBlob(blob: Blob): void {
  const url = URL.createObjectURL(blob);
  const audio = new Audio(url);
  audio.onended = () => URL.revokeObjectURL(url);
  void audio.play().catch(() => URL.revokeObjectURL(url));
}

export function downloadBlob(name: string, blob: Blob): void {
  const anchor = document.createElement("a");
  anchor.href = URL.createObjectURL(blob);
  anchor.download = name;
  anchor.click();
  setTimeout(() => URL.revokeObjectURL(anchor.href), 2000);
}
