import type {
  ConverseCommandInput,
  ConverseStreamCommandInput,
  Message,
  ToolConfiguration,
} from "@aws-sdk/client-bedrock-runtime";
import { resolveSamplingParams } from "../../models/modelRegistry.js";
import {
  nativeTransportMode,
  resolveNativeDialect,
} from "../rules/nativeDialect.js";
import { getRequestDefault } from "../rules/requestDefaults.js";
import { getRequestFields } from "../rules/requestFields.js";

const fields = getRequestFields("bedrock");
const defaultTemperature = getRequestDefault("bedrock", "temperature");
const defaultSystemPrompt = getRequestDefault("bedrock", "systemPrompt");

/**
 * Resolve the wire once, before middleware transforms the turn.
 * @internal Its types come from the optional Bedrock SDK, so it stays out of
 * the published declarations.
 */
export function createBedrockDialect(
  provider: string,
  model: string,
  operation: "generate" | "stream",
  options: { temperature?: number; systemPrompt?: string },
) {
  const route = resolveNativeDialect(provider, model);
  if (
    route?.wire !== "bedrock-converse" ||
    route.transportHook !== "bedrock.converse" ||
    route.historyHook !== "bedrock.converseHistory" ||
    route.system !== "system-blocks"
  ) {
    throw new Error("Invalid Bedrock Converse dialect configuration");
  }

  const streaming = nativeTransportMode(route, operation) === "stream";
  const sampling = resolveSamplingParams(
    provider,
    model,
    { temperature: options.temperature ?? defaultTemperature },
    streaming ? "bedrock.converseStream" : "bedrock.converse",
  );

  return {
    streaming,
    sampling,
    systemPromptText: options.systemPrompt || defaultSystemPrompt,
    buildCommandInput(
      modelId: string,
      messages: Message[],
      system: string,
      maxTokens: number | undefined,
      temperature: number | undefined,
      toolConfig: ToolConfiguration | null,
    ): ConverseCommandInput & ConverseStreamCommandInput {
      return {
        modelId,
        messages,
        // Middleware can remove the system prompt. Converse rejects a blank block.
        ...(system ? { system: [{ text: system }] } : {}),
        inferenceConfig: {
          [fields.maxTokens]: maxTokens,
          ...(temperature !== undefined && {
            [fields.temperature]: temperature,
          }),
        },
        ...(toolConfig ? { toolConfig } : {}),
      };
    },
  };
}
