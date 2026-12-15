import { randomUUID } from "crypto";

import {
  estimateTokenUsage,
  createSageMakerStream,
  parseUsageFromResponseBody,
} from "./streaming.js";
import type {
  OpenAICompatV3CallToolChoice,
  OpenAICompatV3CallTools,
  InvokeEndpointParams,
  InvokeEndpointResponse,
  SageMakerConfig,
  SageMakerModelConfig,
  SageMakerOpenAIToolCall,
  UnknownRecord,
} from "../../types/index.js";
import { logger } from "../../utils/logger.js";
import {
  getFinishReasonMap,
  translateFinishReason,
} from "../rules/finishReasons.js";
import { getToolChoiceMap, translateToolChoice } from "../rules/toolRules.js";

import {
  nativeTransportMode,
  resolveNativeDialect,
} from "../rules/nativeDialect.js";
import { getRequestDefault } from "../rules/requestDefaults.js";
import { getRequestFields } from "../rules/requestFields.js";

const fields = getRequestFields("sagemaker");
const defaultTemperature = getRequestDefault("sagemaker", "temperature");
const defaultTopP = getRequestDefault("sagemaker", "topP");
const SAGEMAKER_ENDPOINT_FINISH = getFinishReasonMap("sagemaker", "endpoint");
const SAGEMAKER_TOOL_CHOICE = getToolChoiceMap("sagemaker", "openai");

/** The endpoint accepts flattened history for both JSON and streaming calls. */
export function createSageMakerDialect(
  provider: string,
  model: string,
  operation: "generate" | "stream",
  options: Record<string, unknown>,
  modelConfig: SageMakerModelConfig,
) {
  const route = resolveNativeDialect(provider, model);
  if (
    route?.wire !== "hf-tgi" ||
    route.transportHook !== "sagemaker.invokeEndpoint" ||
    route.historyHook !== "sagemaker.flattenPrompt" ||
    route.system !== "inputs"
  ) {
    throw new Error("Invalid SageMaker endpoint dialect configuration");
  }
  const mode = nativeTransportMode(route, operation);
  if (mode === "stream") {
    throw new Error("Unsupported SageMaker transport mode");
  }
  const promptText = flattenPrompt(options);
  if (mode === "json") {
    logger.debug("SageMaker doGenerate called", {
      endpointName: modelConfig.endpointName,
      promptLength: promptText.length,
      maxTokens: options.maxTokens,
      temperature: options.temperature,
    });
  } else {
    logger.debug("SageMaker doStream called", {
      endpointName: modelConfig.endpointName,
      promptLength: promptText.length,
    });
  }
  const request = buildRequest(options, promptText);
  const streaming = mode === "stream-or-synthetic";

  // Keep rawCall.rawPrompt unflagged. Serialize inside the host's fallback boundary.
  function buildCommandInput(): InvokeEndpointParams {
    const body = streaming
      ? { ...request, parameters: { ...request.parameters, stream: true } }
      : request;
    return {
      EndpointName: modelConfig.endpointName,
      Body: JSON.stringify(body),
      ContentType: (streaming && modelConfig.contentType) || "application/json",
      Accept: (streaming && modelConfig.accept) || "application/json",
      abortSignal: readAbortSignal(options.abortSignal),
    };
  }

  const shared = { request, buildCommandInput };
  if (mode === "json") {
    return {
      ...shared,
      mode,
      readResponse(response: InvokeEndpointResponse) {
        return readJsonResponse(response, promptText);
      },
    } as const;
  }
  return {
    ...shared,
    mode,
    readResponse(body: AsyncIterable<Uint8Array>, config: SageMakerConfig) {
      return createSageMakerStream(body, modelConfig.endpointName, config, {
        prompt: promptText,
        onChunk: (chunk) => {
          logger.debug("Streaming chunk received", {
            contentLength: chunk.content?.length || 0,
            done: chunk.done,
          });
        },
        onComplete: (usage) => {
          logger.debug("Streaming completed", {
            usage,
            endpointName: modelConfig.endpointName,
          });
        },
        onError: (error) => {
          logger.error("Streaming error", {
            error: error.message,
            endpointName: modelConfig.endpointName,
          });
        },
      });
    },
  } as const;
}

function readAbortSignal(signal: unknown) {
  return signal instanceof AbortSignal ? signal : undefined;
}

function readJsonResponse(
  response: InvokeEndpointResponse,
  promptText: string,
) {
  const responseBody = JSON.parse(new TextDecoder().decode(response.Body));
  const generatedText = extractTextFromResponse(responseBody);

  // Extract tool calls if present (Phase 4 enhancement)
  const toolCalls = extractToolCallsFromResponse(responseBody);

  // Prefer the endpoint's REAL token counts; only fall back to the
  // char-heuristic estimate when the response reports none.
  const usage =
    parseUsageFromResponseBody(responseBody) ??
    estimateTokenUsage(promptText, generatedText);

  // Determine finish reason based on response content
  let finishReason:
    | "stop"
    | "length"
    | "content-filter"
    | "tool-calls"
    | "error"
    | "unknown" = "stop";
  if (toolCalls && toolCalls.length > 0) {
    finishReason = "tool-calls";
  } else if (responseBody.finish_reason) {
    finishReason = mapSageMakerFinishReason(responseBody.finish_reason);
  }

  return { generatedText, toolCalls, usage, finishReason };
}

function buildRequest(options: Record<string, unknown>, promptText: string) {
  const parameters = {
    ...(options.maxTokens !== undefined
      ? { [fields.maxTokens]: options.maxTokens }
      : {}),
    [fields.temperature]: options.temperature ?? defaultTemperature,
    [fields.topP]: options.topP ?? defaultTopP,
    // Empty stops are part of the endpoint contract.
    [fields.stopSequences]: options.stopSequences || [],
  };
  const request: UnknownRecord & { parameters: typeof parameters } = {
    inputs: promptText,
    parameters,
  };

  // Add tool support if tools are present. `options.tools` arrives here in
  // the AI SDK's LanguageModelV2/V3 call-options shape — a flat
  // `{ type: "function", name, description?, inputSchema }` per tool (see
  // `LanguageModelV3FunctionTool` in @ai-sdk/provider), the same shape
  // every other provider's tool converter consumes (compare
  // `v3ToolsToOpenAI` in openaiChatCompletionsClient.ts). It is NOT the
  // nested OpenAI Chat Completions wire format.
  const tools = options.tools;
  if (tools && Array.isArray(tools) && tools.length > 0) {
    request.tools = convertToolsToSageMakerFormat(
      tools as OpenAICompatV3CallTools,
    );

    // Add tool choice if specified
    const toolChoice = (options as UnknownRecord)
      .toolChoice as OpenAICompatV3CallToolChoice;
    if (toolChoice) {
      request.tool_choice = convertToolChoiceToSageMakerFormat(toolChoice);
    }

    logger.debug("Added tool support to SageMaker request", {
      toolCount: tools.length,
      toolChoice: toolChoice,
    });
  }

  // Add structured output support (Phase 4)
  const responseFormat = (options as UnknownRecord)
    .responseFormat as UnknownRecord;
  if (responseFormat) {
    request.response_format =
      convertResponseFormatToSageMakerFormat(responseFormat);

    logger.debug("Added structured output support to SageMaker request", {
      responseFormat: responseFormat.type,
    });
  }

  logger.debug("Converted to SageMaker request format", {
    inputLength: promptText.length,
    parameters: request.parameters,
    hasTools: !!request.tools,
  });

  return request;
}

/**
 * Convert AI SDK tools (`LanguageModelV3FunctionTool | LanguageModelV3ProviderTool`,
 * the same union every other provider's tool converter accepts — see
 * `v3ToolsToOpenAI` in openaiChatCompletionsClient.ts) into the SageMaker
 * wire format, which mirrors the OpenAI Chat Completions nested
 * `{ function: { name, description, parameters } }` convention.
 *
 * Function tools carry their fields flat (`tool.name`, `tool.inputSchema`,
 * etc.) — there is no `tool.function` sub-object on the AI SDK side.
 * `type: "provider"` tools (provider-defined tools like web search) have
 * no SageMaker equivalent; they're dropped explicitly with a debug log
 * rather than crashing or being sent malformed.
 */
function convertToolsToSageMakerFormat(
  tools: OpenAICompatV3CallTools,
): UnknownRecord[] {
  const schemaField = fields.toolSchema;
  if (!schemaField) {
    throw new Error("Missing SageMaker tool schema field");
  }
  const converted: UnknownRecord[] = [];
  for (const tool of tools) {
    if (tool.type !== "function") {
      logger.debug("SageMaker: dropping tool with no SageMaker equivalent", {
        toolType: tool.type,
        toolName: tool.name,
      });
      continue;
    }
    converted.push({
      type: "function",
      function: {
        name: tool.name,
        description: tool.description || "",
        [schemaField]: tool.inputSchema || {},
      },
    });
  }
  return converted;
}

/**
 * Convert an AI SDK tool choice (`LanguageModelV3ToolChoice`) into the
 * SageMaker/OpenAI-style wire format. The AI SDK shape is
 * `{ type: "auto" | "none" | "required" }` or `{ type: "tool", toolName }`
 * — never the nested `{ type: "function", function: { name } }` shape.
 */
function convertToolChoiceToSageMakerFormat(
  toolChoice: OpenAICompatV3CallToolChoice,
): UnknownRecord | string {
  return translateToolChoice(SAGEMAKER_TOOL_CHOICE, toolChoice) as
    | UnknownRecord
    | string;
}

/**
 * Convert Vercel AI SDK response format to SageMaker format (Phase 4)
 */
function convertResponseFormatToSageMakerFormat(
  responseFormat: UnknownRecord,
): UnknownRecord {
  if (responseFormat.type === "json_object") {
    return {
      type: "json_object",
      schema: responseFormat.schema || undefined,
    };
  }

  if (responseFormat.type === "json_schema") {
    return {
      type: "json_schema",
      json_schema: {
        name: (responseFormat.json_schema as UnknownRecord)?.name || "response",
        description:
          (responseFormat.json_schema as UnknownRecord)?.description ||
          "Generated response",
        schema: (responseFormat.json_schema as UnknownRecord)?.schema || {},
      },
    };
  }

  // Default to text
  return {
    type: "text",
  };
}

function flattenPrompt(options: Record<string, unknown>): string {
  const { messages } = options;
  const prompt = Array.isArray(messages) ? messages : options.prompt;
  if (!Array.isArray(prompt)) {
    return String(prompt);
  }
  return prompt
    .filter((msg: UnknownRecord) => msg.role && msg.content)
    .map((msg: UnknownRecord) => {
      if (typeof msg.content === "string") {
        return `${msg.role}: ${msg.content}`;
      }
      return `${msg.role}: ${JSON.stringify(msg.content)}`;
    })
    .join("\n");
}

/**
 * Extract generated text from SageMaker response
 */
function extractTextFromResponse(responseBody: UnknownRecord): string {
  // Handle common SageMaker response formats
  if (typeof responseBody === "string") {
    return responseBody;
  }

  if (responseBody.generated_text) {
    return responseBody.generated_text as string;
  }

  if (responseBody.outputs) {
    return responseBody.outputs as string;
  }

  if (responseBody.text) {
    return responseBody.text as string;
  }

  if (Array.isArray(responseBody) && responseBody[0]?.generated_text) {
    return responseBody[0].generated_text;
  }

  // Handle response with tool calls
  if (responseBody.choices && Array.isArray(responseBody.choices)) {
    const choice = responseBody.choices[0];
    if (typeof choice?.message?.content === "string") {
      return choice.message.content;
    }
    // A tool-only assistant turn has no text. Serializing the entire
    // endpoint response here would replay its envelope as assistant prose.
    if (choice?.message?.tool_calls?.length) {
      return "";
    }
  }

  // Fallback: stringify the entire response
  return JSON.stringify(responseBody);
}

/**
 * Extract tool calls from SageMaker response (Phase 4)
 */
function extractToolCallsFromResponse(
  responseBody: UnknownRecord,
): SageMakerOpenAIToolCall[] | undefined {
  // Handle OpenAI-compatible format (common for many SageMaker models)
  if (responseBody.choices && Array.isArray(responseBody.choices)) {
    const choice = responseBody.choices[0];
    if (choice?.message?.tool_calls) {
      return choice.message.tool_calls.map(
        (toolCall: UnknownRecord): SageMakerOpenAIToolCall => ({
          type: "function",
          id: String(toolCall.id || `call_${randomUUID()}`),
          function: {
            name: String((toolCall.function as UnknownRecord).name),
            arguments: String((toolCall.function as UnknownRecord).arguments),
          },
        }),
      );
    }
  }

  // Handle custom SageMaker tool call format
  if (responseBody.tool_calls && Array.isArray(responseBody.tool_calls)) {
    return responseBody.tool_calls as SageMakerOpenAIToolCall[];
  }

  // Handle Anthropic-style tool use
  if (responseBody.content && Array.isArray(responseBody.content)) {
    const toolUses = responseBody.content.filter(
      (item: UnknownRecord) => item.type === "tool_use",
    );
    if (toolUses.length > 0) {
      return toolUses.map(
        (toolUse: UnknownRecord): SageMakerOpenAIToolCall => ({
          type: "function",
          id: String(toolUse.id || `call_${randomUUID()}`),
          function: {
            name: String(toolUse.name),
            arguments: JSON.stringify(toolUse.input || {}),
          },
        }),
      );
    }
  }

  return undefined;
}

/**
 * Map SageMaker finish reason to standardized format
 */
function mapSageMakerFinishReason(
  sagemakerReason: string,
): "stop" | "length" | "content-filter" | "tool-calls" | "error" | "unknown" {
  return translateFinishReason(SAGEMAKER_ENDPOINT_FINISH, sagemakerReason) as
    | "stop"
    | "length"
    | "content-filter"
    | "tool-calls"
    | "error"
    | "unknown";
}
