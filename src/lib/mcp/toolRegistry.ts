/**
 * MCP Tool Registry - Extended Registry with Tool Management
 * Updated to match industry standard camelCase interfaces
 */

import type {
  DiscoveredMcp,
  ToolResult,
  MCPServerInfo,
  MCPServerCategory,
  ToolImplementation,
  ToolInfo,
  ExecutionContext,
  FileToolRootPolicy,
  UnknownRecord,
  HITLApprovalTarget,
  HITLManager,
} from "../types/index.js";
import { MCPRegistry } from "./registry.js";
import { registryLogger } from "../utils/logger.js";
import { randomUUID } from "crypto";
import { shouldDisableBuiltinTools } from "../utils/toolUtils.js";
import {
  createDirectAgentTools,
  directAgentTools,
} from "../agent/directTools.js";
import {
  boundFileToolRoots,
  resolveFileToolRootPolicy,
} from "../utils/fileToolRoots.js";
import { convertZodToJsonSchema } from "../utils/schemaConversion.js";
import { detectCategory, createMCPServerInfo } from "../utils/mcpDefaults.js";
import { FlexibleToolValidator } from "./flexibleToolValidator.js";
import {
  ErrorFactory,
  isAbortError,
  throwIfSignalAborted,
} from "../utils/errorHandling.js";

import { HITLCancelledError, HITLError } from "../hitl/hitlErrors.js";
import {
  approvalTargetOf,
  bindApprovalTarget,
  isRefusalResult,
  markRefusalResult,
  registeredToolAlwaysConfirmed,
  resolveToolCallConfirmation,
  sameApprovalTarget,
} from "../hitl/toolCallConfirmation.js";
import { withSpan, tracers, ATTR } from "../telemetry/index.js";
import { SpanStatusCode, type Span } from "@opentelemetry/api";
import { getAuthContext } from "../auth/authContext.js";

export class MCPToolRegistry extends MCPRegistry {
  private tools: Map<string, ToolInfo> = new Map();
  private toolImplementations: Map<string, ToolImplementation> = new Map(); // Store actual tool implementations
  private toolExecutionStats: Map<
    string,
    { count: number; totalTime: number }
  > = new Map();
  private builtInServerInfos: MCPServerInfo[] = []; // DIRECT storage for MCPServerInfo
  private hitlManager?: HITLManager; // Optional HITL manager for safety mechanisms
  /**
   * Tools that must never go through a request batcher (agent tools). Kept
   * on the registry, beside the tools themselves, so every NeuroLink
   * instance that shares this registry sees the same mark.
   */
  private unbatchableTools = new Set<string>();
  // The owning NeuroLink's file-tool roots, for callers (HTTP tool routes, CLI)
  // that execute built-in tools on this registry without a bound policy.
  private fileToolRootResolver: () => FileToolRootPolicy = () =>
    resolveFileToolRootPolicy({});

  constructor() {
    super();
    if (!shouldDisableBuiltinTools()) {
      this.registerDirectTools();
    }
  }

  /**
   * Set HITL manager for human-in-the-loop safety mechanisms
   * @param hitlManager - HITL manager instance (optional, can be undefined to disable)
   */
  setHITLManager(hitlManager?: HITLManager): void {
    this.hitlManager = hitlManager;
    if (hitlManager && hitlManager.isEnabled()) {
      registryLogger.info("HITL safety mechanisms enabled for tool execution");
    } else {
      registryLogger.debug("HITL safety mechanisms disabled or not configured");
    }
  }

  /**
   * Get current HITL manager
   */
  getHITLManager(): HITLManager | undefined {
    return this.hitlManager;
  }

  /**
   * Mark a tool as never batched, or clear the mark. Agent tools are marked
   * when they are registered.
   */
  setToolUnbatchable(toolName: string, unbatchable: boolean): void {
    if (unbatchable) {
      this.unbatchableTools.add(toolName);
    } else {
      this.unbatchableTools.delete(toolName);
    }
  }

  /** Whether a tool must never go through a request batcher. */
  isToolUnbatchable(toolName: string): boolean {
    return this.unbatchableTools.has(toolName);
  }

  /**
   * Resolve file-tool roots for built-in tools executed on this registry
   * without a per-call policy. Set by the NeuroLink instance that created it.
   */
  setFileToolRootResolver(resolver: () => FileToolRootPolicy): void {
    this.fileToolRootResolver = resolver;
  }

  /**
   * The built-in tool bound to the policy that applies to this execution: one
   * NeuroLink bound on the context, else this registry's owner's roots.
   */
  private directToolFor(
    toolName: string,
    fallback: unknown,
    context?: ExecutionContext,
  ): unknown {
    const policy = boundFileToolRoots(context) ?? this.fileToolRootResolver();
    if (policy.roots === null) {
      return fallback;
    }
    const bound: Record<string, unknown> = createDirectAgentTools(policy);
    return bound[toolName] ?? fallback;
  }

  /**
   * Register all direct tools from directAgentTools
   */
  private registerDirectTools(): void {
    registryLogger.debug("Auto-registering direct tools...");

    for (const [toolName, toolDef] of Object.entries(directAgentTools)) {
      // Skip undefined tools
      if (!toolDef) {
        registryLogger.warn(
          `Skipping undefined tool during registration: ${toolName}`,
        );
        continue;
      }

      const toolId = `direct.${toolName}`;
      // Register the tool's real parameter schema (converted from Zod) instead
      // of a `{}` placeholder — token-budget accounting and tool listings read
      // this ToolInfo, and an empty schema makes both under-count reality.
      const inputSchema = convertZodToJsonSchema(
        (toolDef as { inputSchema?: unknown }).inputSchema as Parameters<
          typeof convertZodToJsonSchema
        >[0],
      ) as ToolInfo["inputSchema"];
      const toolInfo: ToolInfo = {
        name: toolName,
        description: toolDef.description || `Direct tool: ${toolName}`,
        inputSchema,
        serverId: "direct",
        category: detectCategory({ isBuiltIn: true, serverId: "direct" }),
      };

      this.tools.set(toolId, toolInfo);
      this.toolImplementations.set(toolId, {
        execute: async (params: unknown, context?: ExecutionContext) => {
          try {
            // Direct tools from AI SDK expect their specific parameter structure
            // Each tool validates its own parameters, so we safely pass them through
            const boundTool = this.directToolFor(
              toolName,
              toolDef,
              context,
            ) as {
              execute: (params: unknown, ctx: unknown) => Promise<unknown>;
            };
            const result = await boundTool.execute(params, {
              toolCallId: context?.sessionId || "unknown",
              messages: [],
            });

            // Return the result wrapped in our standard format
            return {
              success: true,
              data: result,
              metadata: {
                toolName,
                serverId: "direct",
                executionTime: 0,
              },
            };
          } catch (error) {
            return {
              success: false,
              error: error instanceof Error ? error.message : String(error),
              metadata: {
                toolName,
                serverId: "direct",
                executionTime: 0,
              },
            };
          }
        },
        description: toolDef.description,
        inputSchema,
      });

      registryLogger.debug(`Registered direct tool: ${toolName} as ${toolId}`);
    }

    registryLogger.debug(
      `Auto-registered ${Object.keys(directAgentTools).length} direct tools`,
    );
  }

  /**
   * Register a server with its tools - ONLY accepts MCPServerInfo (zero conversions)
   */
  async registerServer(
    serverInfo: MCPServerInfo,
    context?: ExecutionContext,
  ): Promise<void>;
  async registerServer(
    serverId: string,
    serverConfig?: unknown,
    context?: ExecutionContext,
  ): Promise<void>;
  async registerServer(
    serverInfoOrId: MCPServerInfo | string,
    _serverConfigOrContext?: unknown | ExecutionContext,
    _context?: ExecutionContext,
  ): Promise<void> {
    // Handle both signatures for backward compatibility
    let serverInfo: MCPServerInfo;

    if (typeof serverInfoOrId === "string") {
      // Legacy signature: registerServer(serverId, serverConfig, context)
      const serverId = serverInfoOrId;

      // Convert legacy call to MCPServerInfo format using smart defaults
      serverInfo = createMCPServerInfo({
        id: serverId,
        name: serverId,
        tools: [],
        isExternal: true,
      });
    } else {
      // New signature: registerServer(serverInfo, context)
      serverInfo = serverInfoOrId;
    }
    const serverId = serverInfo.id;

    // Use MCPServerInfo.tools array directly - ZERO conversions!
    const toolsObject: Record<string, ToolImplementation> = {};
    for (const tool of serverInfo.tools) {
      toolsObject[tool.name] = {
        execute:
          tool.execute ||
          (async () => {
            throw new Error(`Tool ${tool.name} has no execute function`);
          }),
        description: tool.description,
        inputSchema: tool.inputSchema,
        category: detectCategory({
          existingCategory: serverInfo.metadata?.category,
          serverId: serverInfo.id,
        }),
      };
    }

    const plugin: DiscoveredMcp = {
      metadata: {
        name: serverInfo.name,
        description: serverInfo.description,
        category: detectCategory({
          existingCategory: serverInfo.metadata?.category,
          serverId: serverInfo.id,
        }),
      },
      tools: toolsObject,
      configuration: {},
    };

    // Key by the server id, the same key unregisterServer() removes by.
    // metadata.name is display text: two servers may share it, and the
    // parent register() would let the second silently replace the first.
    this.plugins.set(serverId, plugin);
    registryLogger.debug(`Registered plugin: ${plugin.metadata.name}`);

    // Use MCPServerInfo.tools array directly - ZERO conversions!
    const tools = serverInfo.tools;
    for (const tool of tools) {
      // For custom tools, use just the tool name to avoid redundant serverId.toolName format
      // For other tools, use fully-qualified serverId.toolName to avoid collisions
      const isCustomTool = serverId.startsWith("custom-tool-");
      const toolId = isCustomTool ? tool.name : `${serverId}.${tool.name}`;
      const toolTimeoutMs = serverInfo.metadata?.toolTimeoutMs as
        | number
        | undefined;
      const toolMaxRetries = serverInfo.metadata?.toolMaxRetries as
        | number
        | undefined;
      const toolTotalTimeoutMs = serverInfo.metadata?.toolTotalTimeoutMs as
        | number
        | undefined;
      const toolInfo = {
        name: tool.name,
        description: tool.description,
        inputSchema: tool.inputSchema as Record<string, unknown> | undefined,
        outputSchema: undefined, // MCPServerInfo.tools doesn't have outputSchema
        serverId,
        category: detectCategory({
          existingCategory: serverInfo.metadata?.category,
          serverId: serverInfo.id,
        }),
        permissions: [], // MCPServerInfo.tools doesn't have permissions
        ...(toolTimeoutMs !== undefined && { timeoutMs: toolTimeoutMs }),
        ...(toolMaxRetries !== undefined && { maxRetries: toolMaxRetries }),
        ...(toolTotalTimeoutMs !== undefined && {
          totalTimeoutMs: toolTotalTimeoutMs,
        }),
      };

      // Register only with fully-qualified toolId to avoid collisions
      this.tools.set(toolId, toolInfo);

      // Store the actual tool implementation for execution using toolId as key
      this.toolImplementations.set(toolId, {
        execute:
          tool.execute ||
          (async () => {
            throw new Error(`Tool ${tool.name} has no execute function`);
          }),
        description: tool.description,
        inputSchema: tool.inputSchema,
        category: detectCategory({
          existingCategory: serverInfo.metadata?.category,
          serverId: serverInfo.id,
        }),
        ...(toolTimeoutMs !== undefined && { timeoutMs: toolTimeoutMs }),
        ...(toolMaxRetries !== undefined && { maxRetries: toolMaxRetries }),
        ...(toolTotalTimeoutMs !== undefined && {
          totalTimeoutMs: toolTotalTimeoutMs,
        }),
      });

      // Tool registered successfully
    }

    // Store MCPServerInfo directly - NO recreation needed!
    if (tools.length > 0) {
      const category = detectCategory({
        existingCategory: serverInfo.metadata?.category,
        serverId: serverInfo.id,
      });

      // Only store in builtInServerInfos if it's a real in-memory MCP server
      // Do NOT create fake servers for built-in direct tools
      if (category === "in-memory") {
        // Use the original MCPServerInfo directly - ZERO conversions!
        this.builtInServerInfos.push(serverInfo);

        registryLogger.debug(
          `Added ${category} server to builtInServerInfos: ${serverId} with ${tools.length} tools`,
        );
      }
    }
  }

  /**
   * Execute a tool with enhanced context and automatic result wrapping
   *
   * This method handles both raw return values and ToolResult objects:
   * - Raw values (primitives, objects) are automatically wrapped in ToolResult format
   * - Existing ToolResult objects are enhanced with execution metadata
   * - All results include execution timing and context information
   *
   * @param toolName - Name of the tool to execute
   * @param args - Parameters to pass to the tool execution function
   * @param context - Execution context with session, user, and environment info
   * @returns Promise resolving to ToolResult object with data, metadata, and usage info
   * @throws Error if tool is not found or execution fails
   *
   * @example
   * ```typescript
   * // Tool that returns raw value
   * const result = await toolRegistry.executeTool("calculator", { a: 5, b: 3, op: "add" });
   * // result.data === 8, result.metadata contains execution info
   *
   * // Tool that returns ToolResult
   * const result = await toolRegistry.executeTool("complexTool", { input: "test" });
   * // result is enhanced ToolResult with additional metadata
   * ```
   */
  async executeTool<T = unknown>(
    toolName: string,
    args?: unknown,
    context?: ExecutionContext,
  ): Promise<T> {
    const startTime = Date.now();

    // Resolve serverId eagerly for span attributes
    let preResolvedServerId: string | undefined;
    const toolEntry = this.tools.get(toolName);
    if (toolEntry) {
      preResolvedServerId = toolEntry.serverId;
    } else {
      for (const toolInfo of this.tools.values()) {
        if (toolInfo.name === toolName) {
          preResolvedServerId = toolInfo.serverId;
          break;
        }
      }
    }

    return withSpan(
      {
        name: "tool.registry.execute",
        tracer: tracers.mcp,
        attributes: {
          "tool.name": toolName,
          [ATTR.MCP_SERVER_ID]: preResolvedServerId || "builtin",
          // Registry-level wrapper around the `tool` observation of the same
          // call: it stays an OpenTelemetry span but is not exported.
          [ATTR.NL_INTERNAL]: true,
        },
      },
      async (span) => {
        try {
          registryLogger.info(
            `🔧 [TOOL_EXECUTION] Starting execution: ${toolName}`,
            {
              hasArgs: args !== undefined,
              hasContext: context !== undefined,
              sessionId: context?.sessionId,
            },
          );

          const { tool, toolId } = this.resolveToolExecutionTarget(toolName);
          if (!tool) {
            throw new Error(`Tool '${toolName}' not found in registry`);
          }

          // Classify tool type for observability
          const serverId = tool.serverId || "unknown";
          const toolType =
            serverId === "direct"
              ? "builtin"
              : serverId.startsWith("custom-tool-")
                ? "custom"
                : "mcp";
          span.setAttribute("tool.type", toolType);
          span.setAttribute(ATTR.MCP_SERVER_ID, serverId);

          const execContext = this.createExecutionContext(context);

          // Get the tool implementation using the resolved toolId
          const toolImpl = this.toolImplementations.get(toolId);
          registryLogger.debug(
            `Looking for tool '${toolName}' (toolId: '${toolId}'), found: ${!!toolImpl}, type: ${typeof toolImpl?.execute}`,
          );
          registryLogger.debug(
            `Available tools:`,
            Array.from(this.toolImplementations.keys()),
          );

          if (!toolImpl || typeof toolImpl?.execute !== "function") {
            throw new Error(
              `Tool '${toolName}' implementation not found or not executable`,
            );
          }

          // Capture argument metadata (avoid logging raw values which may contain secrets)
          let argsStr: string;
          try {
            argsStr = JSON.stringify(args).slice(0, 4096);
          } catch {
            argsStr = "[unserializable]";
          }
          span.setAttribute("tool.arguments_present", args !== undefined);
          span.setAttribute("tool.arguments_size", argsStr.length);

          // The registration as it stands before anyone is asked: what a
          // confirmation raised here is an approval of.
          const askedAbout: HITLApprovalTarget = {
            toolId,
            info: tool,
            implementation: toolImpl,
            execute: toolImpl.execute,
            name: tool.name,
            serverId: tool.serverId,
          };

          // HITL Safety Check. A call that NeuroLink.executeTool already gated
          // arrives with its decision recorded and is never asked again; a
          // direct caller without one is asked here.
          const confirmation = await this.confirmToolCall(
            toolName,
            args,
            tool.serverId,
            execContext,
            span,
            tool.name,
          );

          // A call cancelled during its confirmation must not start.
          throwIfSignalAborted(execContext.abortSignal);

          const finalArgs = confirmation.args;

          // An approval given here is bound to the call's state like a
          // gate's: a retry with the same state after the tool was replaced
          // is checked against what the human approved, not run unasked.
          if (
            confirmation.asked &&
            execContext.hitlState &&
            approvalTargetOf(execContext.hitlState) === undefined
          ) {
            bindApprovalTarget(execContext.hitlState, askedAbout);
          }

          // An approval is for the registration the human was asked about:
          // the one a gate bound to the call's state, else the one this call
          // resolved before its own confirmation. A tool registered again,
          // removed or changed in place since is not run on that approval.
          // A call nobody was asked about has no approval to protect, so a
          // host that re-registers its tools per request does not cancel it.
          const boundTarget = approvalTargetOf(execContext.hitlState);
          if (
            (boundTarget !== undefined || confirmation.asked) &&
            !sameApprovalTarget(
              boundTarget ?? askedAbout,
              this.approvalTargetFor(toolName),
            )
          ) {
            throw new HITLCancelledError(
              `Tool '${toolName}' was registered again or changed after its confirmation; the call was not run`,
            );
          }

          // Execute the actual tool (with potentially modified arguments)
          registryLogger.debug(
            `Executing tool '${toolName}' with args:`,
            finalArgs,
          );
          const toolResult = await toolImpl.execute(finalArgs, execContext);

          // Properly wrap raw results in ToolResult format
          let result: ToolResult;

          // Check if result is already a ToolResult object
          if (
            toolResult &&
            typeof toolResult === "object" &&
            "success" in toolResult &&
            typeof (toolResult as ToolResult).success === "boolean"
          ) {
            // Result is already a ToolResult, enhance with metadata
            const toolResultObj = toolResult as ToolResult;
            result = {
              ...toolResultObj,
              usage: {
                ...(toolResultObj.usage || {}),
                executionTime: Date.now() - startTime,
              },
              metadata: {
                ...(toolResultObj.metadata || {}),
                toolName,
                serverId: tool.serverId,
                sessionId: execContext.sessionId,
                executionTime: Date.now() - startTime,
              },
            };
            // A tool that returns another call's refusal returns a refusal.
            if (isRefusalResult(toolResult)) {
              markRefusalResult(result);
            }
          } else {
            // Result is a raw value, wrap it in ToolResult format
            result = {
              success: true,
              data: toolResult,
              usage: {
                executionTime: Date.now() - startTime,
              },
              metadata: {
                toolName,
                serverId: tool.serverId,
                sessionId: execContext.sessionId,
                executionTime: Date.now() - startTime,
              },
            };
          }

          // Update statistics
          const duration = Date.now() - startTime;
          this.updateStats(toolName, duration);

          // Record success on span
          let resultStr: string;
          try {
            resultStr = JSON.stringify(result.data) ?? "undefined";
          } catch {
            resultStr = "[unserializable]";
          }
          span.setAttribute("tool.result_length", resultStr.length);
          span.setAttribute("tool.success", true);

          registryLogger.debug(
            `Tool '${toolName}' executed successfully in ${duration}ms`,
          );
          return result as T;
        } catch (error) {
          if (error instanceof HITLError) {
            // A human's "no" (or a withdrawn card) is an outcome, not a fault.
            registryLogger.info(
              `Tool '${toolName}' refused by its HITL confirmation: ${error.message}`,
            );
          } else if (isAbortError(error)) {
            // So is a call its caller cancelled.
            registryLogger.info(`Tool '${toolName}' stopped by its signal`);
          } else {
            registryLogger.error(`Tool execution failed: ${toolName}`, error);
          }

          // Record failure on span
          span.setAttribute("tool.success", false);

          // Rethrow precondition errors (tool not found, not executable)
          const errMsg = error instanceof Error ? error.message : String(error);
          if (
            errMsg.includes("not found in registry") ||
            errMsg.includes("not executable")
          ) {
            throw error;
          }

          // Explicitly set ERROR status — we're returning (not throwing) so withSpan
          // won't automatically detect this as an error (gap T3 fix)
          span.setStatus({
            code: SpanStatusCode.ERROR,
            message: errMsg,
          });
          if (error instanceof Error) {
            span.recordException(error);
          }

          // Return runtime execution errors in ToolResult format
          const errorResult = {
            success: false,
            data: null,
            error: error instanceof Error ? error.message : String(error),
            usage: {
              executionTime: Date.now() - startTime,
            },
            metadata: {
              toolName,
              sessionId: context?.sessionId,
            },
          };

          return (
            error instanceof HITLError
              ? markRefusalResult(errorResult)
              : errorResult
          ) as T;
        }
      },
    );
  }

  /**
   * List all available tools (updated signature with filtering)
   */
  // Method overloads to support both interfaces
  async listTools(): Promise<ToolInfo[]>;
  async listTools(context: ExecutionContext): Promise<ToolInfo[]>;
  async listTools(filter: {
    category?: string;
    serverId?: string;
    serverCategory?: string;
    permissions?: string[];
    context?: ExecutionContext;
  }): Promise<ToolInfo[]>;
  async listTools(
    filterOrContext?:
      | {
          category?: string;
          serverId?: string;
          serverCategory?: string;
          permissions?: string[];
          context?: ExecutionContext;
        }
      | ExecutionContext,
  ): Promise<ToolInfo[]> {
    // FIXED: Return unique tools (avoid duplicates from dual registration)
    const uniqueTools = new Map<string, ToolInfo>();

    for (const tool of this.tools.values()) {
      const key = `${tool.serverId || "unknown"}.${tool.name}`;
      if (!uniqueTools.has(key)) {
        uniqueTools.set(key, tool);
      }
    }

    let result = Array.from(uniqueTools.values());

    // Determine if parameter is a filter object or just context
    let filter:
      | {
          category?: string;
          serverId?: string;
          serverCategory?: string;
          permissions?: string[];
          context?: ExecutionContext;
        }
      | undefined;

    if (filterOrContext) {
      // Check if it's a filter object (has filter-specific properties) or just context
      if ("sessionId" in filterOrContext || "userId" in filterOrContext) {
        // It's an ExecutionContext, treat as no filter
        filter = undefined;
      } else {
        // It's a filter object
        filter = filterOrContext as UnknownRecord;
      }
    }

    // Apply filters if provided
    if (filter) {
      if (filter.category) {
        result = result.filter((tool) => tool.category === filter.category);
      }

      if (filter.serverId) {
        result = result.filter((tool) => tool.serverId === filter.serverId);
      }

      if (filter.serverCategory) {
        result = result.filter((tool) => {
          const server = this.get(tool.serverId || "");
          return server?.metadata?.category === filter.serverCategory;
        });
      }

      if (filter.permissions && filter.permissions.length > 0) {
        result = result.filter((tool) => {
          const toolPermissions =
            (tool as ToolInfo & { permissions?: string[] }).permissions || [];
          return (
            filter.permissions?.some((perm) =>
              toolPermissions.includes(perm),
            ) ?? false
          );
        });
      }
    }

    registryLogger.debug(
      `Listed ${result.length} unique tools (${filter ? "filtered" : "unfiltered"})`,
    );
    return result;
  }

  private resolveToolExecutionTarget(toolName: string): {
    tool: ToolInfo | undefined;
    toolId: string;
  } {
    registryLogger.info(
      `🔍 [TOOL_LOOKUP] Direct lookup result for '${toolName}':`,
      this.tools.has(toolName),
    );
    return this.findToolEntry(toolName);
  }

  /** The entry `toolName` resolves to: by id first, then by its bare name. */
  private findToolEntry(toolName: string): {
    tool: ToolInfo | undefined;
    toolId: string;
  } {
    let tool = this.tools.get(toolName);

    let toolId = toolName;
    if (!tool) {
      const matches = Array.from(this.tools.entries()).filter(
        ([, toolInfo]) => toolInfo.name === toolName,
      );
      if (matches.length > 1) {
        throw ErrorFactory.toolExecutionFailed(
          toolName,
          new Error(
            `Ambiguous tool name '${toolName}'. Use fully-qualified name 'serverId.${toolName}'.`,
          ),
        );
      }
      if (matches.length === 1) {
        [toolId, tool] = matches[0];
      }
    }

    return { tool, toolId };
  }

  /**
   * The registration `toolName` resolves to right now, as an approval is
   * bound to it (`bindApprovalTarget`): the entry, its implementation and
   * that implementation's `execute`, with the name and server they carry.
   * Undefined for an unknown, ambiguous or non-executable tool.
   */
  approvalTargetFor(toolName: string): HITLApprovalTarget | undefined {
    let entry: { tool: ToolInfo | undefined; toolId: string };
    try {
      entry = this.findToolEntry(toolName);
    } catch {
      return undefined;
    }
    const implementation = this.toolImplementations.get(entry.toolId);
    if (!entry.tool || !implementation) {
      return undefined;
    }
    return {
      toolId: entry.toolId,
      info: entry.tool,
      implementation,
      execute: implementation.execute,
      name: entry.tool.name,
      serverId: entry.tool.serverId,
    };
  }

  private createExecutionContext(context?: ExecutionContext): ExecutionContext {
    let authUserId: string | undefined;
    try {
      authUserId = getAuthContext()?.user?.id;
    } catch {
      // Auth context not available — that's fine
    }

    return {
      ...context,
      sessionId: context?.sessionId ?? randomUUID(),
      userId: context?.userId ?? authUserId,
    };
  }

  /**
   * The registry's inline HITL check, for a caller that arrives without a
   * recorded decision (a direct `executeTool` caller). Throws when the call
   * must not run, which `executeTool` reports as `{ success: false }`;
   * otherwise returns the arguments to run with.
   */
  private async confirmToolCall(
    toolName: string,
    args: unknown,
    serverId: string | undefined,
    execContext: ExecutionContext,
    span: Span,
    canonicalName: string,
  ): Promise<{ args: unknown; asked: boolean }> {
    const action = await resolveToolCallConfirmation(
      this.hitlManager,
      toolName,
      args,
      execContext.hitlState,
      {
        serverId,
        sessionId: execContext.sessionId,
        userId: execContext.userId,
        signal: execContext.abortSignal,
      },
      {
        log: (message) => registryLogger.info(message),
        span,
        alwaysConfirm:
          this.hitlManager !== undefined &&
          registeredToolAlwaysConfirmed(
            this.hitlManager,
            canonicalName,
            serverId,
          ),
      },
    );
    if (!action.run) {
      throw action.error;
    }
    return { args: action.args, asked: action.asked === true };
  }

  /**
   * Get tool information with server details
   */
  getToolInfo(
    toolName: string,
  ): { tool: ToolInfo; server: { id: string } } | undefined {
    // Try to find the tool by fully-qualified name first
    let tool = this.tools.get(toolName);

    // If not found, search for tool by name across all entries (for backward compatibility)
    if (!tool) {
      for (const toolInfo of this.tools.values()) {
        if (toolInfo.name === toolName) {
          tool = toolInfo;
          break;
        }
      }
    }
    if (!tool) {
      return undefined;
    }

    return {
      tool,
      server: {
        id: tool.serverId || "unknown-server",
      },
    };
  }

  /**
   * Update execution statistics
   */
  private updateStats(toolName: string, executionTime: number): void {
    const stats = this.toolExecutionStats.get(toolName) || {
      count: 0,
      totalTime: 0,
    };

    stats.count += 1;
    stats.totalTime += executionTime;

    this.toolExecutionStats.set(toolName, stats);
  }

  /**
   * Get execution statistics
   */
  getExecutionStats(): Record<
    string,
    { count: number; averageTime: number; totalTime: number }
  > {
    const result: Record<
      string,
      { count: number; averageTime: number; totalTime: number }
    > = {};

    for (const [toolName, stats] of this.toolExecutionStats.entries()) {
      result[toolName] = {
        count: stats.count,
        totalTime: stats.totalTime,
        averageTime: stats.totalTime / stats.count,
      };
    }

    return result;
  }

  /**
   * Clear execution statistics
   */
  clearStats(): void {
    this.toolExecutionStats.clear();
  }

  /**
   * Get built-in servers
   * @returns Array of MCPServerInfo for built-in tools
   */
  getBuiltInServerInfos(): MCPServerInfo[] {
    return this.builtInServerInfos;
  }

  /**
   * Get tools by category
   */
  getToolsByCategory(category: string): ToolInfo[] {
    // Return unique tools by fully-qualified toolId
    const uniqueTools = new Map<string, ToolInfo>();
    for (const [toolId, tool] of this.tools.entries()) {
      if (tool.category === category && !uniqueTools.has(toolId)) {
        uniqueTools.set(toolId, tool);
      }
    }
    return Array.from(uniqueTools.values());
  }

  /**
   * NL-001: Get available tools, filtering out those with OPEN circuit breakers.
   * Returns both the filtered tools and the list of unavailable tool names.
   */
  getAvailableTools(
    circuitBreakers: Map<
      string,
      import("../utils/errorHandling.js").CircuitBreaker
    >,
  ): { tools: ToolInfo[]; unavailableTools: string[] } {
    const allTools = Array.from(this.tools.values());
    const unavailableTools: string[] = [];
    const tools: ToolInfo[] = [];

    for (const tool of allTools) {
      const breakerKey = `${tool.serverId || "unknown"}.${tool.name}`;
      const breaker = circuitBreakers.get(breakerKey);
      if (breaker && breaker.getState() === "open") {
        unavailableTools.push(tool.name);
      } else {
        tools.push(tool);
      }
    }

    return { tools, unavailableTools };
  }

  /**
   * Check if tool exists
   */
  hasTool(toolName: string): boolean {
    // Check by fully-qualified name first, then fallback to first matching tool name
    if (this.tools.has(toolName)) {
      return true;
    }
    for (const tool of this.tools.values()) {
      if (tool.name === toolName) {
        return true;
      }
    }
    return false;
  }

  /**
   * Register a tool with implementation directly
   * This is used for external MCP server tools
   */
  async registerTool(
    toolId: string,
    toolInfo: ToolInfo,
    toolImpl: ToolImplementation,
  ): Promise<void> {
    registryLogger.debug(`Registering tool: ${toolId}`);

    // Universal safety validation using FlexibleToolValidator
    // Only blocks truly dangerous cases to support maximum MCP tool compatibility
    const validation = FlexibleToolValidator.validateToolInfo(toolId, {
      description: toolInfo.description,
      serverId: toolInfo.serverId,
    });

    if (!validation.isValid) {
      registryLogger.error(
        `Tool registration failed for ${toolId}: ${validation.error}`,
      );
      throw new Error(`Tool validation failed: ${validation.error}`);
    }

    // Log any warnings but allow registration to proceed
    if (validation.warnings && validation.warnings.length > 0) {
      registryLogger.warn(
        `Tool registration warnings for ${toolId}:`,
        validation.warnings,
      );
    }

    registryLogger.debug(
      `✅ Tool '${toolId}' passed flexible validation - registration proceeding`,
    );

    this.tools.set(toolId, toolInfo);
    this.toolImplementations.set(toolId, toolImpl);

    registryLogger.debug(`Successfully registered tool: ${toolId}`);
  }

  /**
   * Remove a tool
   */
  removeTool(toolName: string): boolean {
    // Remove by fully-qualified name first, then fallback to first matching tool name
    let removed = false;
    if (this.tools.has(toolName)) {
      this.tools.delete(toolName);
      this.toolImplementations.delete(toolName); // Fix memory leak
      this.toolExecutionStats.delete(toolName);
      registryLogger.info(`Removed tool: ${toolName}`);
      removed = true;
    } else {
      // Remove all tools with matching name
      for (const [toolId, tool] of Array.from(this.tools.entries())) {
        if (tool.name === toolName) {
          this.tools.delete(toolId);
          this.toolImplementations.delete(toolId); // Fix memory leak
          this.toolExecutionStats.delete(toolId);
          registryLogger.info(`Removed tool: ${toolId}`);
          removed = true;
        }
      }
    }
    return removed;
  }

  /**
   * Get tool count
   */
  getToolCount(): number {
    return this.tools.size;
  }

  /**
   * Get comprehensive statistics
   */
  getStats(): {
    totalServers: number;
    totalTools: number;
    serversByCategory: Record<string, number>;
    toolsByCategory: Record<string, number>;
    executionStats: Record<
      string,
      { count: number; averageTime: number; totalTime: number }
    >;
  } {
    const servers = this.list(); // Get all registered servers
    const allTools = Array.from(this.tools.values());

    // Count servers by category
    const serversByCategory: Record<string, number> = {};
    for (const server of servers) {
      const category =
        server.metadata?.category || ("uncategorized" as MCPServerCategory);
      serversByCategory[category] = (serversByCategory[category] || 0) + 1;
    }

    // Count tools by category
    const toolsByCategory: Record<string, number> = {};
    for (const tool of allTools) {
      const category = tool.category || ("uncategorized" as MCPServerCategory);
      toolsByCategory[category] = (toolsByCategory[category] || 0) + 1;
    }

    return {
      totalServers: servers.length,
      totalTools: allTools.length,
      serversByCategory,
      toolsByCategory,
      executionStats: this.getExecutionStats(),
    };
  }

  /**
   * Unregister a server
   */
  unregisterServer(serverId: string): boolean {
    // Remove all tools for this server
    const removedTools: string[] = [];
    for (const [toolId, tool] of this.tools.entries()) {
      if (tool.serverId === serverId) {
        this.tools.delete(toolId);
        this.toolImplementations.delete(toolId); // Fix memory leak
        this.toolExecutionStats.delete(toolId); // Fix memory leak
        this.unbatchableTools.delete(toolId);
        removedTools.push(toolId);
      }
    }

    // Remove from builtInServerInfos storage
    const originalLength = this.builtInServerInfos.length;
    this.builtInServerInfos = this.builtInServerInfos.filter(
      (server) => server.id !== serverId,
    );
    const removedFromBuiltIn = originalLength > this.builtInServerInfos.length;

    // Remove from parent registry
    const removed = this.unregister(serverId);

    registryLogger.info(
      `Unregistered server ${serverId}, removed ${removedTools.length} tools${
        removedFromBuiltIn ? " and server from builtInServerInfos" : ""
      }`,
    );
    return removed;
  }
}

// Create default instance
export const toolRegistry = new MCPToolRegistry();
export const defaultToolRegistry = toolRegistry;
