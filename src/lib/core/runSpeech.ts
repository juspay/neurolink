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
    const result = await execute.stream(request.options);
    let receivedAudio = false;
    for await (const chunk of result.stream) {
      request.options.abortSignal?.throwIfAborted();
      if (
        "type" in chunk &&
        (chunk.type === "tts_audio" || chunk.type === "audio")
      ) {
        receivedAudio = true;
        yield { type: "media", kind: "speech", stream: true, chunk };
        request.options.abortSignal?.throwIfAborted();
      }
    }
    request.options.abortSignal?.throwIfAborted();
    if (result.ttsMetadata?.error) {
      throw new Error(result.ttsMetadata.error.message);
    }
    if (!receivedAudio) {
      throw new Error("Speech stream returned no audio");
    }
    return result;
  }

  const result = await execute.generate(request.options);
  request.options.abortSignal?.throwIfAborted();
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
