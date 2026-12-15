import type {
  EnhancedGenerateResult,
  GenerateResult,
  RunAdapter,
  RunExecution,
  RunImageOptions,
  RunProviderMediaExecution,
  TextGenerationOptions,
} from "../types/index.js";

export function imageLegacy(
  options: TextGenerationOptions,
  startTime: number,
  execute: RunProviderMediaExecution,
): Promise<EnhancedGenerateResult> {
  return execute(options, startTime);
}

export async function* runImage(
  options: RunImageOptions,
  execute: RunExecution["generate"],
): RunAdapter<"image", GenerateResult> {
  if (!options.model || options.output?.format !== undefined) {
    throw new TypeError(
      "Image generation requires an image model and no text format",
    );
  }
  const result = await execute(options);
  options.abortSignal?.throwIfAborted();
  if (!result.imageOutput) {
    throw new Error("Image generation returned no image");
  }
  yield {
    type: "media",
    kind: "image",
    imageOutput: result.imageOutput,
    result,
  };
  return result;
}
