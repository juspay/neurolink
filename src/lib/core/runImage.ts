import type {
  EnhancedGenerateResult,
  GenerateResult,
  ProviderStreamChunk,
  RunAdapter,
  RunExecution,
  RunImageOptions,
  RunPayloadByKind,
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

// A provider may already have delivered the image on its stream. Adapting
// that chunk must never start another generation or invent a MIME type.
export function imageMediaEvent(
  result: GenerateResult,
  chunk?: Extract<ProviderStreamChunk, { type: "image" }>,
): RunPayloadByKind["image"] {
  const imageOutput = chunk?.imageOutput ?? result.imageOutput;
  if (!imageOutput) {
    throw new Error("Image generation returned no image");
  }
  return {
    type: "media",
    kind: "image",
    imageOutput,
    result:
      result.imageOutput === imageOutput ? result : { ...result, imageOutput },
  };
}

export async function* runImage(
  options: RunImageOptions,
  execute: RunExecution["generate"],
): RunAdapter<"image", GenerateResult> {
  if (
    !options.model ||
    options.output?.format !== undefined ||
    (options.output?.mode !== undefined && options.output.mode !== "text")
  ) {
    throw new TypeError(
      "Image generation requires an image model and no conflicting output mode or format",
    );
  }
  const result = await execute(options);
  options.abortSignal?.throwIfAborted();
  yield imageMediaEvent(result);
  return result;
}
