/**
 * NeuroLink AI Core Server
 * Wraps existing AI provider functionality as MCP tools for orchestration
 * Integrates AIProviderFactory with Factory-First MCP architecture
 */

import { z } from "zod";
import type {
  Unknown,
  NeuroLinkExecutionContext,
  ToolResult,
} from "../../../types/index.js";
import { createMCPServer } from "../../factory.js";
import {
  getBestProvider,
  getAvailableProviders,
} from "../../../utils/providerUtils.js";
import { logger } from "../../../utils/logger.js";
import {
  findBuiltInDescriptor,
  inProviderTraitList,
} from "../../../factories/providerDescriptors.js";
import { ProviderImageAdapter } from "../../../adapters/providerImageAdapter.js";
import { TokenUtils } from "../../../constants/tokens.js";

/**
 * What the MCP provider report says a provider can do, from the provider's
 * own data: vision models in vision.json, the inference kinds it serves, its
 * safe output limit in limits.json, and the labels in descriptors.json.
 */
function describeProviderCapabilities(provider: string) {
  const descriptor = findBuiltInDescriptor(provider);
  if (descriptor === undefined) {
    // An unknown provider has no data behind any capability.
    return {
      multimodal: false,
      streaming: false,
      maxTokens: TokenUtils.getProviderTokenLimit(provider),
      costEfficient: false,
      localExecution: false,
      openSource: false,
    };
  }
  // Every lookup uses the canonical name, so an alias reads the same data.
  const name = descriptor.name;
  return {
    multimodal: ProviderImageAdapter.getSupportedModels(name).length > 0,
    // An embedding or image provider streams no text, whatever kinds it
    // inherits for the fallback chain and the health sweep.
    streaming:
      !inProviderTraitList(name, "noTextOutput") &&
      (descriptor.inferenceKinds ?? ["generate", "stream"]).includes("stream"),
    maxTokens: TokenUtils.getProviderTokenLimit(name),
    costEfficient: inProviderTraitList(name, "costEfficient"),
    localExecution: descriptor.localRuntime === true,
    openSource: inProviderTraitList(name, "openWeights"),
  };
}

/**
 * AI Core Server - Central hub for AI provider management
 * Provides provider selection and status checking functionality
 */
export const aiCoreServer = createMCPServer({
  id: "neurolink-ai-core",
  title: "NeuroLink AI Core",
  description:
    "Core AI provider management with automatic fallback and status monitoring",
  category: "aiProviders",
  version: "1.2.0",
  capabilities: [
    "provider-selection",
    "automatic-fallback",
    "multi-provider-support",
    "provider-status-monitoring",
  ],
});

/**
 * Provider Selection Input Schema
 */
const ProviderSelectionSchema = z.object({
  preferred: z.string().optional(),
  requirements: z
    .object({
      multimodal: z.boolean().optional(),
      streaming: z.boolean().optional(),
      maxTokens: z.number().optional(),
      costEfficient: z.boolean().optional(),
    })
    .optional(),
});

/**
 * Register Provider Selection Tool
 * Intelligent provider selection based on requirements and availability
 */
aiCoreServer.registerTool({
  name: "select-provider",
  description:
    "Select the best available AI provider based on requirements and availability",
  category: "provider-management",
  inputSchema: ProviderSelectionSchema,
  isImplemented: true,
  execute: async (
    params: Unknown,
    context: NeuroLinkExecutionContext,
  ): Promise<ToolResult> => {
    const startTime = Date.now();

    try {
      const typedParams = params as {
        requirements?: Unknown;
        preferred?: string;
      };
      logger.debug(
        `[AI-Core] Selecting provider with requirements:`,
        typedParams.requirements,
      );

      // Use existing provider selection logic
      const availableProviders = getAvailableProviders();
      const selectedProvider = await getBestProvider(typedParams.preferred);

      // Get provider capabilities

      const capabilities = describeProviderCapabilities(selectedProvider);

      const executionTime = Date.now() - startTime;

      logger.debug(
        `[AI-Core] Selected provider: ${selectedProvider} in ${executionTime}ms`,
      );

      return {
        success: true,
        data: {
          provider: selectedProvider,
          available: availableProviders,
          capabilities,
          reason: typedParams.preferred
            ? `Preferred provider ${typedParams.preferred} selected`
            : "Best available provider selected",
          selectedAt: new Date().toISOString(),
        },
        usage: {
          executionTime,
        },
        metadata: {
          toolName: "select-provider",
          serverId: "neurolink-ai-core",
          sessionId: context.sessionId,
          timestamp: Date.now(),
          executionTime,
        },
      };
    } catch (error) {
      const executionTime = Date.now() - startTime;
      const errorMessage =
        error instanceof Error ? error.message : String(error);

      logger.debug(`[AI-Core] Provider selection failed: ${errorMessage}`);

      return {
        success: false,
        error: errorMessage,
        metadata: {
          toolName: "select-provider",
          serverId: "neurolink-ai-core",
          sessionId: context.sessionId,
          timestamp: Date.now(),
          executionTime,
        },
      };
    }
  },
});

/**
 * Register Provider Status Tool
 * Check health and availability of AI providers
 */
aiCoreServer.registerTool({
  name: "check-provider-status",
  description: "Check the health and availability status of AI providers",
  category: "provider-management",
  inputSchema: z.object({
    provider: z.string().optional(),
    includeCapabilities: z.boolean().default(true),
  }),
  isImplemented: true,
  execute: async (
    params: Unknown,
    context: NeuroLinkExecutionContext,
  ): Promise<ToolResult> => {
    const startTime = Date.now();

    try {
      const typedParams = params as {
        provider?: string;
        includeCapabilities?: boolean;
      };
      logger.debug(
        `[AI-Core] Checking provider status for: ${typedParams.provider || "all providers"}`,
      );

      const availableProviders = getAvailableProviders();
      const providerStatuses = [];

      const providersToCheck = typedParams.provider
        ? [typedParams.provider]
        : availableProviders;

      for (const provider of providersToCheck) {
        try {
          // Quick health check (can be enhanced with actual API calls)
          const isAvailable = availableProviders.includes(provider);

          providerStatuses.push({
            provider,
            status: isAvailable ? "available" : "unavailable",
            capabilities: typedParams.includeCapabilities
              ? {
                  textGeneration: true,
                  ...describeProviderCapabilities(provider),
                }
              : undefined,
            lastChecked: new Date().toISOString(),
          });
        } catch (error) {
          providerStatuses.push({
            provider,
            status: "error",
            error: error instanceof Error ? error.message : String(error),
            lastChecked: new Date().toISOString(),
          });
        }
      }

      const executionTime = Date.now() - startTime;

      logger.debug(
        `[AI-Core] Provider status check completed in ${executionTime}ms`,
      );

      return {
        success: true,
        data: {
          providers: providerStatuses,
          summary: {
            total: providerStatuses.length,
            available: providerStatuses.filter((p) => p.status === "available")
              .length,
            unavailable: providerStatuses.filter(
              (p) => p.status === "unavailable",
            ).length,
            errors: providerStatuses.filter((p) => p.status === "error").length,
          },
          checkedAt: new Date().toISOString(),
        },
        usage: {
          executionTime,
        },
        metadata: {
          toolName: "check-provider-status",
          serverId: "neurolink-ai-core",
          sessionId: context.sessionId,
          timestamp: Date.now(),
          executionTime,
        },
      };
    } catch (error) {
      const executionTime = Date.now() - startTime;
      const errorMessage =
        error instanceof Error ? error.message : String(error);

      logger.debug(`[AI-Core] Provider status check failed: ${errorMessage}`);

      return {
        success: false,
        error: errorMessage,
        metadata: {
          toolName: "check-provider-status",
          serverId: "neurolink-ai-core",
          sessionId: context.sessionId,
          timestamp: Date.now(),
          executionTime,
        },
      };
    }
  },
});

// Log successful server creation
logger.debug(
  "[AI-Core] NeuroLink AI Core Server v1.2.0 created with provider management tools:",
  Object.keys(aiCoreServer.tools),
);
