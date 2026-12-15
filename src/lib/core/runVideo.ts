import type {
  EnhancedGenerateResult,
  GenerateResult,
  RunAdapter,
  RunExecution,
  RunProviderMediaExecution,
  RunVideoOptions,
  TextGenerationOptions,
} from "../types/index.js";

export function videoLegacy(
  options: TextGenerationOptions,
  startTime: number,
  execute: RunProviderMediaExecution,
): Promise<EnhancedGenerateResult> {
  return execute(options, startTime);
}

export async function* runVideo(
  options: RunVideoOptions,
  execute: RunExecution["generate"],
): RunAdapter<"video", GenerateResult> {
  if (options.output?.mode !== "video") {
    throw new TypeError("Video generation requires output.mode video");
  }
  const result = await execute(options);
  options.abortSignal?.throwIfAborted();
  if (!result.video) {
    throw new Error("Video generation returned no video");
  }
  yield { type: "media", kind: "video", video: result.video, result };
  return result;
}
