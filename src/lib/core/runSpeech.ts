import type {
  EnhancedGenerateResult,
  GenerateResult,
  RunAdapter,
  RunExecution,
  RunProviderMediaExecution,
  RunSpeechRequest,
  StreamResult,
  TextGenerationOptions,
} from "../types/index.js";
import { raceWithAbort } from "../utils/async/withTimeout.js";
import { withSpeechRunSignal } from "../utils/ttsStream.js";

export function speechLegacy(
  options: TextGenerationOptions,
  startTime: number,
  execute: RunProviderMediaExecution,
): Promise<EnhancedGenerateResult> {
  return execute(options, startTime);
}

export async function* runSpeech(
  request: RunSpeechRequest,
  execute: Pick<RunExecution, "generate" | "stream">,
): RunAdapter<"speech", GenerateResult | StreamResult> {
  if (request.options.tts?.enabled !== true) {
    throw new TypeError("Speech generation requires enabled TTS");
  }
  if (request.stream) {
    const { options } = request;
    const signal = options.abortSignal;
    const result = await execute.stream(
      signal
        ? { ...options, tts: withSpeechRunSignal(options.tts, signal) }
        : options,
    );
    const text: string[] = [];
    let receivedAudio = false;
    for await (const chunk of result.stream) {
      signal?.throwIfAborted();
      if ("content" in chunk) {
        text.push(chunk.content);
      } else if (chunk.type === "tts_audio" || chunk.type === "audio") {
        receivedAudio = true;
        yield { type: "media", kind: "speech", stream: true, chunk };
        signal?.throwIfAborted();
      }
    }

    // The native promise settles only after the stream drains. Its aggregate
    // can contain successful segments even when another segment failed.
    signal?.throwIfAborted();
    const audio = await result.audio;
    signal?.throwIfAborted();
    const failure = result.ttsMetadata?.error;
    if (audio) {
      const aggregate: GenerateResult = {
        content: text.join(""),
        provider: result.provider,
        model: result.model,
        usage: result.usage,
        finishReason: result.metadata?.finishReason ?? result.finishReason,
        stopReason: result.metadata?.stopReason ?? result.stopReason,
        rawFinishReason:
          result.metadata?.rawFinishReason ?? result.rawFinishReason,
        stepsUsed: result.metadata?.stepsUsed,
        audio,
        ttsMetadata: result.ttsMetadata,
      };
      yield {
        type: "media",
        kind: "speech",
        stream: false,
        audio,
        result: aggregate,
      };
      signal?.throwIfAborted();
    }
    if (failure) {
      throw new Error(failure.message);
    }
    if (!audio && !receivedAudio) {
      throw new Error("Speech stream returned no audio");
    }
    return result;
  }

  const signal = request.options.abortSignal;
  const result = await raceWithAbort(
    execute.generate(request.options),
    signal,
  ).catch((error: unknown) => {
    signal?.throwIfAborted();
    throw error;
  });
  signal?.throwIfAborted();
  if (!result.audio) {
    throw new Error(
      result.ttsMetadata?.error?.message ??
        "Speech synthesis returned no audio",
    );
  }
  yield {
    type: "media",
    kind: "speech",
    stream: false,
    audio: result.audio,
    result,
  };
  return result;
}
