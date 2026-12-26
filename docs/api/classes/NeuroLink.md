[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / NeuroLink

# Class: NeuroLink

## Constructors

### Constructor

> **new NeuroLink**(`config?`): `NeuroLink`

#### Parameters

##### config?

[`NeurolinkConstructorConfig`](../type-aliases/NeurolinkConstructorConfig.md)

#### Returns

`NeuroLink`

## Properties

### anthropicThreadStore

> `readonly` **anthropicThreadStore**: `AnthropicThreadStore`

Anthropic message threads left for sessions' next calls (opt-in, in memory,
per process). Forgetting one here does not delete it on the server: the API
has no delete, and the thread expires within an hour.

---

### conversationMemory?

> `optional` **conversationMemory?**: `ConversationMemoryManager` \| `RedisConversationMemoryManager` \| `null`

## Accessors

### tasks

#### Get Signature

> **get** **tasks**(): [`TaskManager`](TaskManager.md)

TaskManager — scheduled and self-running tasks.
Lazy-initialized on first access. Configurable via constructor `tasks` option.
The actual async initialization (Redis connect, backend start) happens
lazily inside TaskManager on first operation.

##### Returns

[`TaskManager`](TaskManager.md)

## Methods

### Generation

#### generate()

> **generate**(`optionsOrPrompt`): `Promise`\<[`GenerateResult`](../type-aliases/GenerateResult.md)\>

Generate AI response with comprehensive feature support.

Primary method for AI generation with support for all NeuroLink features:

- Multi-provider support
- MCP tool integration
- Structured JSON output with Zod schemas
- Conversation memory (Redis or in-memory)
- HITL security workflows
- Middleware execution
- Multimodal inputs (images, PDFs, CSV)

##### Parameters

###### optionsOrPrompt

`string` \| [`GenerateOptions`](../type-aliases/GenerateOptions.md) \| [`DynamicOptions`](../type-aliases/DynamicOptions.md)

Generation options or simple text prompt

`string`

---

[`GenerateOptions`](../type-aliases/GenerateOptions.md)

---

[`DynamicOptions`](../type-aliases/DynamicOptions.md)

##### Returns

`Promise`\<[`GenerateResult`](../type-aliases/GenerateResult.md)\>

Promise resolving to generation result with content and metadata

##### Examples

```typescript
const result = await neurolink.generate({
  input: { text: "Explain quantum computing" },
});
console.log(result.content);
```

```typescript
const result = await neurolink.generate({
  input: { text: "Write a poem" },
  provider: "anthropic",
  model: "claude-3-opus",
});
```

```typescript
const result = await neurolink.generate({
  input: { text: "Read README.md and summarize it" },
  tools: ["readFile"],
});
```

```typescript
import { z } from "zod";

const schema = z.object({
  name: z.string(),
  age: z.number(),
  city: z.string(),
});

const result = await neurolink.generate({
  input: { text: "Extract person info: John is 30 years old from NYC" },
  schema: schema,
});
// result.structuredData is type-safe!
```

```typescript
const result = await neurolink.generate({
  input: { text: "What did we discuss earlier?" },
  context: {
    conversationId: "conv-123",
    userId: "user-456",
  },
});
```

```typescript
const result = await neurolink.generate({
  input: {
    text: "Describe this image",
    images: ["/path/to/image.jpg"],
  },
  provider: "vertex",
});
```

##### Throws

When input text is missing or invalid

##### Throws

When all providers fail to generate content

##### Throws

When structured output validation fails

##### Throws

When HITL approval is denied

##### See

- [GenerateOptions](../type-aliases/GenerateOptions.md) for all available options
- [GenerateResult](../type-aliases/GenerateResult.md) for result structure
- [stream](#stream) for streaming generation

##### Since

1.0.0

### Other

#### getSkillsManager()

> **getSkillsManager**(): [`SkillsManager`](SkillsManager.md) \| `null`

Programmatic access to the skills subsystem (search/list/get/mutations).
Returns null when skills are not configured or failed to initialize.

##### Returns

[`SkillsManager`](SkillsManager.md) \| `null`

---

#### getObservabilityConfig()

> **getObservabilityConfig**(): [`ObservabilityConfig`](../type-aliases/ObservabilityConfig.md) \| `undefined`

Get observability configuration

##### Returns

[`ObservabilityConfig`](../type-aliases/ObservabilityConfig.md) \| `undefined`

---

#### isTelemetryEnabled()

> **isTelemetryEnabled**(): `boolean`

##### Returns

`boolean`

`true` when OpenTelemetry is initialized or a Langfuse exporter is running.

##### Description

Reports whether any tracing backend is active.

---

#### getTelemetryStatus()

> **getTelemetryStatus**(): `object`

Get comprehensive telemetry status including Langfuse and OpenTelemetry state
and every registered exporter with its queued, delivered and dropped spans.
`openTelemetry.enabled` is whether tracing is initialized, as it always
was. Beside a host TracerProvider, `openTelemetry.usingExternalProvider`
is `true`: NeuroLink exports nothing to the endpoint.

##### Returns

`object`

###### enabled

> **enabled**: `boolean`

###### langfuse?

> `optional` **langfuse?**: `object`

###### langfuse.enabled

> **enabled**: `boolean`

###### langfuse.baseUrl?

> `optional` **baseUrl?**: `string`

###### langfuse.environment?

> `optional` **environment?**: `string`

###### openTelemetry?

> `optional` **openTelemetry?**: `object`

###### openTelemetry.enabled

> **enabled**: `boolean`

###### openTelemetry.endpoint?

> `optional` **endpoint?**: `string`

###### openTelemetry.serviceName?

> `optional` **serviceName?**: `string`

###### openTelemetry.usingExternalProvider?

> `optional` **usingExternalProvider?**: `boolean`

###### exporters

> **exporters**: [`ExporterStatus`](../type-aliases/ExporterStatus.md)[]

---

#### getMetrics()

> **getMetrics**(): [`MetricsSummary`](../type-aliases/MetricsSummary.md)

Get aggregated observability metrics (latency, tokens, cost, success rate)

##### Returns

[`MetricsSummary`](../type-aliases/MetricsSummary.md)

---

#### getSpans()

> **getSpans**(): [`SpanData`](../type-aliases/SpanData.md)[]

Get all recorded spans

##### Returns

[`SpanData`](../type-aliases/SpanData.md)[]

---

#### getTraces()

> **getTraces**(): [`TraceView`](../type-aliases/TraceView.md)[]

Get traces (spans grouped by traceId with parent-child hierarchy)

##### Returns

[`TraceView`](../type-aliases/TraceView.md)[]

---

#### resetMetrics()

> **resetMetrics**(): `void`

Reset all collected metrics and spans

##### Returns

`void`

---

#### recordMetricsSpan()

> **recordMetricsSpan**(`span`): `void`

Record a span for metrics tracking

##### Parameters

###### span

[`SpanData`](../type-aliases/SpanData.md)

##### Returns

`void`

---

#### getProviderMetrics()

> **getProviderMetrics**(`options?`): `Promise`\<[`ProviderMetricsResult`](../type-aliases/ProviderMetricsResult.md)\>

Get provider metrics analysis
Retrieves aggregated performance, token usage, latency, and success rates per provider.

##### Parameters

###### options?

[`ProviderMetricsOptions`](../type-aliases/ProviderMetricsOptions.md)

Filtering options

##### Returns

`Promise`\<[`ProviderMetricsResult`](../type-aliases/ProviderMetricsResult.md)\>

Comprehensive provider metrics result

---

#### getCostAnalysis()

> **getCostAnalysis**(`options?`): `Promise`\<[`CostAnalysisResult`](../type-aliases/CostAnalysisResult.md)\>

Get cost analysis breakdown
Analyzes AI generation costs across requested groups and provides future projections.

##### Parameters

###### options?

[`CostAnalysisOptions`](../type-aliases/CostAnalysisOptions.md)

Cost configuration options

##### Returns

`Promise`\<[`CostAnalysisResult`](../type-aliases/CostAnalysisResult.md)\>

Detailed cost analysis breakdown

---

#### getTeamAnalytics()

> **getTeamAnalytics**(`options?`): `Promise`\<[`TeamAnalyticsResult`](../type-aliases/TeamAnalyticsResult.md)\>

Get team-wide usage analytics
Retrieves request counts, unique active users, provider breakdown, and quality scoring.

##### Parameters

###### options?

[`TeamAnalyticsOptions`](../type-aliases/TeamAnalyticsOptions.md)

Team query options

##### Returns

`Promise`\<[`TeamAnalyticsResult`](../type-aliases/TeamAnalyticsResult.md)\>

Comprehensive team analytics report

---

#### initializeLangfuseObservability()

> **initializeLangfuseObservability**(): `Promise`\<`void`\>

Public method to initialize Langfuse observability
This method can be called externally to ensure Langfuse is properly initialized

##### Returns

`Promise`\<`void`\>

---

#### shutdown()

> **shutdown**(): `Promise`\<`void`\>

Gracefully shutdown NeuroLink and all MCP connections

##### Returns

`Promise`\<`void`\>

---

#### generateText()

> **generateText**(`options`): `Promise`\<[`TextGenerationResult`](../type-aliases/TextGenerationResult.md)\>

BACKWARD COMPATIBILITY: Legacy generateText method
Internally calls generate() and converts result format

##### Parameters

###### options

[`TextGenerationOptions`](../type-aliases/TextGenerationOptions.md)

##### Returns

`Promise`\<[`TextGenerationResult`](../type-aliases/TextGenerationResult.md)\>

---

#### streamText()

> **streamText**(`prompt`, `options?`): `Promise`\<`AsyncIterable`\<`string`, `any`, `any`\>\>

BACKWARD COMPATIBILITY: Legacy streamText method
Internally calls stream() and converts result format

##### Parameters

###### prompt

`string`

###### options?

`Partial`\<[`StreamOptions`](../type-aliases/StreamOptions.md)\>

##### Returns

`Promise`\<`AsyncIterable`\<`string`, `any`, `any`\>\>

---

#### run()

##### Call Signature

> **run**\<`R`\>(`request`): `AsyncGenerator`\<[`RunRequestEvent`](../type-aliases/RunRequestEvent.md)\<`R`\[`"kind"`\]\>\>

Run a request and get its typed events. Untagged options still use
[stream](#stream). Tagged requests keep their native options under `options`.
A failure arrives as an `error` event.

###### Type Parameters

###### R

`R` _extends_ [`RunRequest`](../type-aliases/RunRequest.md)

###### Parameters

###### request

`R` & `object`

###### Returns

`AsyncGenerator`\<[`RunRequestEvent`](../type-aliases/RunRequestEvent.md)\<`R`\[`"kind"`\]\>\>

###### Example

```typescript
for await (const event of neurolink.run({ input: { text: "Hi" } })) {
  if (event.type === "text") process.stdout.write(event.delta);
}
```

##### Call Signature

> **run**(`options`): `AsyncGenerator`\<[`RunEvent`](../type-aliases/RunEvent.md)\>

Run a request and get its typed events. Untagged options still use
[stream](#stream). Tagged requests keep their native options under `options`.
A failure arrives as an `error` event.

###### Parameters

###### options

[`StreamOptions`](../type-aliases/StreamOptions.md) \| [`DynamicOptions`](../type-aliases/DynamicOptions.md)

###### Returns

`AsyncGenerator`\<[`RunEvent`](../type-aliases/RunEvent.md)\>

###### Example

```typescript
for await (const event of neurolink.run({ input: { text: "Hi" } })) {
  if (event.type === "text") process.stdout.write(event.delta);
}
```

---

#### stream()

> **stream**(`options`): `Promise`\<[`StreamResult`](../type-aliases/StreamResult.md)\>

##### Parameters

###### options

[`StreamOptions`](../type-aliases/StreamOptions.md) \| [`DynamicOptions`](../type-aliases/DynamicOptions.md)

##### Returns

`Promise`\<[`StreamResult`](../type-aliases/StreamResult.md)\>

---

#### setToolRoutingServers()

> **setToolRoutingServers**(`servers`): `void`

Supplies (or replaces) the pre-call tool routing server catalog.

For hosts that only know their tool servers after constructing NeuroLink
(e.g. tools are registered per session/conversation). Routing must still
be enabled via the constructor's `toolRouting.enabled` — setting servers
alone does not activate it.

##### Parameters

###### servers

[`ToolRoutingServerDescriptor`](../type-aliases/ToolRoutingServerDescriptor.md)[]

##### Returns

`void`

---

#### getKnowledgeStatus()

> **getKnowledgeStatus**(): [`KnowledgeEngineStatus`](../type-aliases/KnowledgeEngineStatus.md) \| `null`

Knowledge-grounding engine health (null when it was not configured).

##### Returns

[`KnowledgeEngineStatus`](../type-aliases/KnowledgeEngineStatus.md) \| `null`

---

#### getEventEmitter()

> **getEventEmitter**(): `TypedEventEmitter`\<[`NeuroLinkEvents`](../type-aliases/NeuroLinkEvents.md)\>

Get the EventEmitter instance to listen to NeuroLink events for real-time monitoring and debugging.
This method provides access to the internal event system that emits events during AI generation,
tool execution, streaming, and other operations for comprehensive observability.

##### Returns

`TypedEventEmitter`\<[`NeuroLinkEvents`](../type-aliases/NeuroLinkEvents.md)\>

EventEmitter instance that emits various NeuroLink operation events

##### Examples

```typescript
// Basic event listening setup
const neurolink = new NeuroLink();
const emitter = neurolink.getEventEmitter();

// Listen to generation events
emitter.on("generation:start", (event) => {
  console.log(`Generation started with provider: ${event.provider}`);
  console.log(`Started at: ${new Date(event.timestamp)}`);
});

emitter.on("generation:end", (event) => {
  console.log(`Generation completed in ${event.responseTime}ms`);
  console.log(`Tools used: ${event.toolsUsed?.length || 0}`);
});

// Listen to streaming events
emitter.on("stream:start", (event) => {
  console.log(`Streaming started with provider: ${event.provider}`);
});

emitter.on("stream:end", (event) => {
  console.log(`Streaming completed in ${event.responseTime}ms`);
  if (event.fallback) console.log("Used fallback streaming");
});

// Listen to tool execution events
emitter.on("tool:start", (event) => {
  console.log(`Tool execution started: ${event.toolName}`);
});

emitter.on("tool:end", (event) => {
  console.log(
    `Tool ${event.toolName} ${event.success ? "succeeded" : "failed"}`,
  );
  console.log(`Execution time: ${event.responseTime}ms`);
});

// Listen to tool registration events
emitter.on("tools-register:start", (event) => {
  console.log(`Registering tool: ${event.toolName}`);
});

emitter.on("tools-register:end", (event) => {
  console.log(
    `Tool registration ${event.success ? "succeeded" : "failed"}: ${event.toolName}`,
  );
});

// Listen to external MCP server events
emitter.on("externalMCP:serverConnected", (event) => {
  console.log(`External MCP server connected: ${event.serverId}`);
  console.log(`Tools available: ${event.toolCount || 0}`);
});

emitter.on("externalMCP:serverDisconnected", (event) => {
  console.log(`External MCP server disconnected: ${event.serverId}`);
  console.log(`Reason: ${event.reason || "Unknown"}`);
});

emitter.on("externalMCP:toolDiscovered", (event) => {
  console.log(`New tool discovered: ${event.toolName} from ${event.serverId}`);
});

// Advanced usage with error handling
emitter.on("error", (error) => {
  console.error("NeuroLink error:", error);
});

// Clean up event listeners when done
function cleanup() {
  emitter.removeAllListeners();
}

process.on("SIGINT", cleanup);
process.on("SIGTERM", cleanup);
```

```typescript
// Advanced monitoring with metrics collection
const neurolink = new NeuroLink();
const emitter = neurolink.getEventEmitter();
const metrics = {
  generations: 0,
  totalResponseTime: 0,
  toolExecutions: 0,
  failures: 0,
};

// Collect performance metrics
emitter.on("generation:end", (event) => {
  metrics.generations++;
  metrics.totalResponseTime += event.responseTime;
  metrics.toolExecutions += event.toolsUsed?.length || 0;
});

emitter.on("tool:end", (event) => {
  if (!event.success) {
    metrics.failures++;
  }
});

// Log metrics every 10 seconds
setInterval(() => {
  const avgResponseTime =
    metrics.generations > 0
      ? metrics.totalResponseTime / metrics.generations
      : 0;

  console.log("NeuroLink Metrics:", {
    totalGenerations: metrics.generations,
    averageResponseTime: `${avgResponseTime.toFixed(2)}ms`,
    totalToolExecutions: metrics.toolExecutions,
    failureRate: `${((metrics.failures / (metrics.toolExecutions || 1)) * 100).toFixed(2)}%`,
  });
}, 10000);
```

**Available Events:**

**Generation Events:**

- `generation:start` - Fired when text generation begins
  - `{ provider: string, timestamp: number }`
- `generation:end` - Fired when text generation completes (or fails / is aborted)
  - `{ provider: string, responseTime: number, toolsUsed?: string[], timestamp: number, success?: boolean, aborted?: boolean, error?: string }`
  - `success` is `false` for both failures and client aborts; `aborted: true`
    distinguishes the latter so consumers can route cancellations
    differently from real errors. Pipeline B's metrics span maps
    `aborted: true` events to `SpanStatus.WARNING` (not ERROR).

**Streaming Events:**

- `stream:start` - Fired when streaming begins
  - `{ provider: string, timestamp: number }`
- `stream:end` - Fired when streaming completes
  - `{ provider: string, responseTime: number, fallback?: boolean }`

**Tool Events:**

- `tool:start` - Fired when tool execution begins
  - `{ toolName: string, timestamp: number }`
- `tool:end` - Fired when tool execution completes
  - `{ toolName: string, responseTime: number, success: boolean, timestamp: number }`
- `tools-register:start` - Fired when tool registration begins
  - `{ toolName: string, timestamp: number }`
- `tools-register:end` - Fired when tool registration completes
  - `{ toolName: string, success: boolean, timestamp: number }`

**External MCP Events:**

- `externalMCP:serverConnected` - Fired when external MCP server connects
  - `{ serverId: string, toolCount?: number, timestamp: number }`
- `externalMCP:serverDisconnected` - Fired when external MCP server disconnects
  - `{ serverId: string, reason?: string, timestamp: number }`
- `externalMCP:serverFailed` - Fired when external MCP server fails
  - `{ serverId: string, error: string, timestamp: number }`
- `externalMCP:toolDiscovered` - Fired when external MCP tool is discovered
  - `{ toolName: string, serverId: string, timestamp: number }`
- `externalMCP:toolRemoved` - Fired when external MCP tool is removed
  - `{ toolName: string, serverId: string, timestamp: number }`
- `externalMCP:serverAdded` - Fired when external MCP server is added
  - `{ serverId: string, config: MCPServerInfo, toolCount: number, timestamp: number }`
- `externalMCP:serverRemoved` - Fired when external MCP server is removed
  - `{ serverId: string, timestamp: number }`

**Error Events:**

- `error` - Fired when an error occurs
  - `{ error: Error, context?: object }`

##### Throws

This method does not throw errors as it returns the internal EventEmitter

##### Since

1.0.0

##### See

- [https://nodejs.org/api/events.html](https://nodejs.org/api/events.html) Node.js EventEmitter documentation
- [NeuroLink.generate](#generate) for events related to text generation
- [NeuroLink.stream](#stream) for events related to streaming
- [NeuroLink.executeTool](#executetool) for events related to tool execution

---

#### hasPendingHITLConfirmation()

> **hasPendingHITLConfirmation**(`confirmationId`): `boolean`

Whether a HITL confirmation is still awaiting a response on THIS instance.

Emitting `hitl:confirmation-response` is not proof the decision landed. The
forwarding listener for that event is installed once at construction, so
`emitter.emit(...)` reports a listener was invoked even when nothing is
waiting — the pending set lives one hop further in, on the HITL manager, and
holds the `resolve`/`reject` of the suspended tool call. An instance built
after the confirmation was issued (a session rebuilt from persisted state)
therefore accepts the event and resolves nothing.

Returns `false` in two different situations, which it deliberately does not
distinguish: HITL was never configured on this instance, and the id is
unknown or already settled. Both mean "emitting a response here achieves
nothing", which is the question this answers. A caller that needs to tell a
configuration mistake from an expired confirmation should check the HITL
config separately rather than read that into this boolean.

This is advisory, not atomic: it reports the state at the moment it is
called. Nothing stops the confirmation timing out immediately afterwards, so
emit on the answer without an `await` in between. Over the case it exists
for — an instance rebuilt from persisted state, whose pending set is empty
and can never repopulate for an id it never issued — absence cannot become
presence, so the answer cannot go stale in the unsafe direction.

##### Parameters

###### confirmationId

`string`

The id from the `hitl:confirmation-request` event

##### Returns

`boolean`

`true` only if this instance is still holding that confirmation

##### Example

```typescript
if (!neurolink.hasPendingHITLConfirmation(confirmationId)) {
  return refuse("This conversation has expired, so the action was not carried out.");
}
neurolink.getEventEmitter().emit("hitl:confirmation-response", { ... });
```

---

#### getToolDedupConfig()

> **getToolDedupConfig**(): [`ToolDedupConfig`](../type-aliases/ToolDedupConfig.md) \| `undefined`

Returns the instance-level tool-dedup configuration, or `undefined` when
toolDedup was not provided at construction time.

The stored object is returned as-is whenever `toolDedup` was supplied,
including when `enabled: false` — only the complete absence of a `toolDedup`
option results in `undefined`.

Called by `BaseProvider.applyToolFiltering` so the dedup pass uses the
same config for every generate/stream call without threading an extra
parameter through the full call stack.

##### Returns

[`ToolDedupConfig`](../type-aliases/ToolDedupConfig.md) \| `undefined`

---

#### getToolsConfig()

> **getToolsConfig**(): [`ToolConfig`](../type-aliases/ToolConfig.md) \| `undefined`

##### Returns

[`ToolConfig`](../type-aliases/ToolConfig.md) \| `undefined`

---

#### getDiscoveryPins()

> **getDiscoveryPins**(`sessionKey`): `ReadonlySet`\<`string`\>

Tools discovered via `search_tools` for a session (`tools.discovery`
mode). Pinned tools are sent in full on every subsequent call of that
session instead of being deferred — discovery cost is paid once.
Reading refreshes the session's recency (LRU), so active conversations
are never the ones evicted at the session cap.

##### Parameters

###### sessionKey

`string`

##### Returns

`ReadonlySet`\<`string`\>

---

#### pinDiscoveredTools()

> **pinDiscoveredTools**(`sessionKey`, `toolNames`): `void`

Pin discovered tools to a session (called by the `search_tools`
meta-tool on hydration). Append-only within a session; the map is
bounded by evicting the least-recently-used session past 1000 sessions.

##### Parameters

###### sessionKey

`string`

###### toolNames

`string`[]

##### Returns

`void`

---

#### checkCredentials()

> **checkCredentials**(`input`): `Promise`\<\{ `provider`: `string`; `status`: `"network"` \| `"unknown"` \| `"ok"` \| `"expired"` \| `"denied"` \| `"missing"`; `detail`: `string`; \}\>

Curator P1-1: synchronous credential health check for a single provider.

Drives a tiny real call against the provider (1-token completion or
`/models` listing depending on provider) to confirm the configured
credentials are valid. Useful at startup so a service can refuse to
boot if its primary provider's credentials are broken instead of
discovering the problem on first user request.

##### Parameters

###### input

the provider to check

###### provider

`string`

###### model?

`string`

##### Returns

`Promise`\<\{ `provider`: `string`; `status`: `"network"` \| `"unknown"` \| `"ok"` \| `"expired"` \| `"denied"` \| `"missing"`; `detail`: `string`; \}\>

`{ provider, status, detail }`. Possible status values:

- `"ok"` — credentials valid and provider reachable
- `"missing"` — required env / credentials not configured
- `"expired"` — credentials present but rejected (401/403)
- `"denied"` — credentials valid but team not whitelisted for any model
- `"network"` — provider unreachable (timeout, ECONNREFUSED, DNS)
- `"unknown"` — other error; consult `detail`

##### Example

```ts
const health = await neurolink.checkCredentials({ provider: "litellm" });
if (health.status !== "ok") {
  throw new Error(`provider not ready: ${health.detail}`);
}
```

---

#### emitToolStart()

> **emitToolStart**(`toolName`, `input`, `startTime?`): `string`

Emit tool start event with execution tracking

##### Parameters

###### toolName

`string`

Name of the tool being executed

###### input

`unknown`

Input parameters for the tool

###### startTime?

`number` = `...`

Timestamp when execution started

##### Returns

`string`

executionId for tracking this specific execution

---

#### emitToolEnd()

> **emitToolEnd**(`toolName`, `result?`, `error?`, `startTime?`, `endTime?`, `executionId?`): `void`

Emit tool end event with execution summary

##### Parameters

###### toolName

`string`

Name of the tool that finished

###### result?

`unknown`

Result from the tool execution

###### error?

`string`

Error message if execution failed

###### startTime?

`number`

When execution started

###### endTime?

`number` = `...`

When execution finished

###### executionId?

`string`

Optional execution ID for tracking

##### Returns

`void`

---

#### getCurrentToolExecutions()

> **getCurrentToolExecutions**(): [`ToolExecutionContext`](../type-aliases/ToolExecutionContext.md)[]

Get current tool execution contexts for stream metadata

##### Returns

[`ToolExecutionContext`](../type-aliases/ToolExecutionContext.md)[]

---

#### getToolExecutionHistory()

> **getToolExecutionHistory**(): [`ToolExecutionSummary`](../type-aliases/ToolExecutionSummary.md)[]

Get tool execution history

##### Returns

[`ToolExecutionSummary`](../type-aliases/ToolExecutionSummary.md)[]

---

#### clearCurrentStreamExecutions()

> **clearCurrentStreamExecutions**(): `void`

Clear current stream tool executions (called at stream start)

##### Returns

`void`

---

#### registerTool()

> **registerTool**(`name`, `tool`, `options?`): `void`

Register a custom tool that will be available to all AI providers

##### Parameters

###### name

`string`

Unique name for the tool

###### tool

Tool in MCPExecutableTool format (unified MCP protocol type)

###### name

`string`

###### description

`string`

###### inputSchema?

`object`

###### execute?

(`params`, `context?`) => `unknown`

###### options?

[`ToolRegistrationOptions`](../type-aliases/ToolRegistrationOptions.md)

##### Returns

`void`

---

#### setToolContext()

> **setToolContext**(`context`): `void`

Set the context that will be passed to tools during execution
This context will be merged with any runtime context passed by the AI model

##### Parameters

###### context

`Record`\<`string`, `unknown`\>

Context object containing session info, tokens, shop data, etc.

##### Returns

`void`

---

#### getToolContext()

> **getToolContext**(): `Record`\<`string`, `unknown`\> \| `undefined`

Get the current tool execution context

##### Returns

`Record`\<`string`, `unknown`\> \| `undefined`

Current context or undefined if not set

---

#### clearToolContext()

> **clearToolContext**(): `void`

Clear the tool execution context

##### Returns

`void`

---

#### registerTools()

> **registerTools**(`tools`): `void`

Register multiple tools at once - Supports both object and array formats

##### Parameters

###### tools

`Record`\<`string`, \{ `name`: `string`; `description`: `string`; `inputSchema?`: `object`; `execute?`: (`params`, `context?`) => `unknown`; \}\> \| `object`[]

Object mapping tool names to MCPExecutableTool format OR Array of tools with names

Object format (existing): { toolName: MCPExecutableTool, ... }
Array format (Lighthouse compatible): [{ name: string, tool: MCPExecutableTool }, ...]

##### Returns

`void`

---

#### unregisterTool()

> **unregisterTool**(`name`): `boolean`

Unregister a custom tool

##### Parameters

###### name

`string`

Name of the tool to remove

##### Returns

`boolean`

true if the tool was removed, false if it didn't exist

---

#### useToolMiddleware()

> **useToolMiddleware**(`middleware`): `this`

Register a global tool middleware that runs on every tool execution.
Middleware receives the tool, params, context, and a next() function.

##### Parameters

###### middleware

[`ToolMiddleware`](../type-aliases/ToolMiddleware.md)

The middleware function to register

##### Returns

`this`

this (for chaining)

---

#### getToolMiddlewares()

> **getToolMiddlewares**(): [`ToolMiddleware`](../type-aliases/ToolMiddleware.md)[]

Get all registered tool middlewares

##### Returns

[`ToolMiddleware`](../type-aliases/ToolMiddleware.md)[]

---

#### flushToolBatch()

> **flushToolBatch**(): `Promise`\<`void`\>

Flush any pending batched tool calls immediately

##### Returns

`Promise`\<`void`\>

---

#### getMCPEnhancementsConfig()

> **getMCPEnhancementsConfig**(): [`MCPEnhancementsConfig`](../type-aliases/MCPEnhancementsConfig.md) \| `undefined`

Get the current MCP enhancements configuration

##### Returns

[`MCPEnhancementsConfig`](../type-aliases/MCPEnhancementsConfig.md) \| `undefined`

---

#### updateAgenticLoopReport()

> **updateAgenticLoopReport**(`sessionId`, `report`, `userId?`): `Promise`\<`void`\>

Update agentic loop report metadata for a conversation session.
Upserts a report entry by reportId — updates existing or adds new.
Only supported when using Redis conversation memory.

##### Parameters

###### sessionId

`string`

The session identifier

###### report

[`AgenticLoopReportMetadata`](../type-aliases/AgenticLoopReportMetadata.md)

The agentic loop report metadata to upsert

###### userId?

`string`

Optional user identifier

##### Returns

`Promise`\<`void`\>

##### Throws

Error if conversation memory is not initialized or is not Redis-backed

##### Example

```typescript
await neurolink.updateAgenticLoopReport("session-123", {
  reportId: "report-abc",
  reportType: "META",
  reportStatus: "INPROGRESS",
});
```

---

#### getCustomTools()

> **getCustomTools**(): `Map`\<`string`, \{ `name`: `string`; `description`: `string`; `inputSchema?`: `object`; `execute?`: (`params`, `context?`) => `unknown`; \}\>

Get all registered custom tools

##### Returns

`Map`\<`string`, \{ `name`: `string`; `description`: `string`; `inputSchema?`: `object`; `execute?`: (`params`, `context?`) => `unknown`; \}\>

Map of tool names to MCPExecutableTool format

---

#### addInMemoryMCPServer()

> **addInMemoryMCPServer**(`serverId`, `serverInfo`): `Promise`\<`void`\>

Add an in-memory MCP server (from git diff)
Allows registration of pre-instantiated server objects

##### Parameters

###### serverId

`string`

Unique identifier for the server

###### serverInfo

[`MCPServerInfo`](../type-aliases/MCPServerInfo.md)

Server configuration

##### Returns

`Promise`\<`void`\>

---

#### getInMemoryServers()

> **getInMemoryServers**(): `Map`\<`string`, [`MCPServerInfo`](../type-aliases/MCPServerInfo.md)\>

Get all registered in-memory servers as a Map for ID-based lookup.

This method is primarily used when you need O(1) lookup by server ID,
such as in `testMCPServer()` for checking if a specific server exists.

##### Returns

`Map`\<`string`, [`MCPServerInfo`](../type-aliases/MCPServerInfo.md)\>

Map of server IDs to MCPServerInfo

##### See

[getInMemoryServerInfos](#getinmemoryserverinfos) for array-based access (useful for iteration/spreading)

---

#### getInMemoryServerInfos()

> **getInMemoryServerInfos**(): [`MCPServerInfo`](../type-aliases/MCPServerInfo.md)[]

Get in-memory servers as an array of MCPServerInfo.

This method is the canonical source for in-memory server filtering.
It fetches from the centralized tool registry and filters servers
with the "in-memory" category.

Use this method when you need to:

- Iterate over all in-memory servers
- Spread servers into another array (e.g., in `listMCPServers()`)
- Get a count of in-memory servers

##### Returns

[`MCPServerInfo`](../type-aliases/MCPServerInfo.md)[]

Array of MCPServerInfo for in-memory servers

##### See

[getInMemoryServers](#getinmemoryservers) for Map-based access (useful for ID lookups)

---

#### getAutoDiscoveredServerInfos()

> **getAutoDiscoveredServerInfos**(): [`MCPServerInfo`](../type-aliases/MCPServerInfo.md)[]

Get auto-discovered servers as MCPServerInfo - ZERO conversion needed

##### Returns

[`MCPServerInfo`](../type-aliases/MCPServerInfo.md)[]

Array of MCPServerInfo

---

#### executeTool()

> **executeTool**\<`T`\>(`toolName`, `params?`, `options?`): `Promise`\<`T`\>

Execute a specific tool by name with robust error handling
Supports both custom tools and MCP server tools with timeout, retry, and circuit breaker patterns

##### Type Parameters

###### T

`T` = `unknown`

##### Parameters

###### toolName

`string`

Name of the tool to execute

###### params?

`unknown` = `{}`

Parameters to pass to the tool

###### options?

Execution options including optional authentication context

###### timeout?

`number`

Bound on ONE attempt.

###### maxRetries?

`number`

###### totalTimeoutMs?

`number`

Bound on the WHOLE execution — every attempt plus the delays between
them. Defaults to `timeout * (maxRetries + 1)`, which is what the
retry loop already spent, so omitting it changes nothing.

###### retryDelayMs?

`number`

###### disableToolCache?

`boolean`

Disable tool result caching for this call

###### bypassBatcher?

`boolean`

Bypass the request batcher for this call

###### abortSignal?

`AbortSignal`

The caller's cancellation signal. Aborting it while the call waits
for a human confirmation withdraws the card (`hitl:cancelled`) and
runs nothing. Once it has fired, no attempt starts: a call cancelled
before it starts rejects with an abort error, gated or not (a gated
one raises no card), and an abort between attempts stops the
retries. A
registered tool also receives it as `abortSignal` in its execution
context, in place of any signal set with `setToolContext()`; one
passed in `authContext` still wins, and is used for all of the above
when this option is absent. A result produced after it fired is
never cached, and a call that passes it is never batched.

###### pauseDeadline?

[`PauseDeadline`](../type-aliases/PauseDeadline.md)

Pauses the caller's own deadline for this call (a model loop's
per-tool bound) while the call waits for a human confirmation, and
returns the function that resumes it. The gate calls it around the
wait only, and every outcome resumes it, with the time that was left.
Provider tool loops pass it; a direct caller rarely needs it.

###### authContext?

\{\[`key`: `string`\]: `unknown`; `userId?`: `string`; `sessionId?`: `string`; `user?`: `Record`\<`string`, `unknown`\>; \}

###### authContext.userId?

`string`

###### authContext.sessionId?

`string`

###### authContext.user?

`Record`\<`string`, `unknown`\>

##### Returns

`Promise`\<`T`\>

Tool execution result

---

#### confirmBuiltInToolCall()

> **confirmBuiltInToolCall**(`toolName`, `args`, `options?`): `Promise`\<[`HITLOutcomeAction`](../type-aliases/HITLOutcomeAction.md)\>

Confirm one call to a built-in tool that a model loop runs directly (the
file, time and math tools a provider hands the model, which never pass
through `executeTool`). It is the same confirmation step `executeTool`
runs for a registered tool, before the tool's body: the same manager, the
same rule (`requiresConfirmation` on the tool's name and arguments), the
same outcomes, and the call's signal and the loop's deadline pause. The
built-ins that change the machine (`writeFile`, `executeBashCommand`) are
also asked when the rule does not match, unless the host set
`hitl.confirmBuiltinTools: false`.

Returns `{ run: true, args }` (the approved, possibly modified,
arguments) or `{ run: false, error }` for a refusal. A tool that needs no
confirmation, or HITL off, runs unchanged and nothing is asked.

##### Parameters

###### toolName

`string`

###### args

`unknown`

###### options?

###### abortSignal?

`AbortSignal`

###### pauseDeadline?

[`PauseDeadline`](../type-aliases/PauseDeadline.md)

##### Returns

`Promise`\<[`HITLOutcomeAction`](../type-aliases/HITLOutcomeAction.md)\>

---

#### getAllAvailableTools()

> **getAllAvailableTools**(): `Promise`\<[`ToolInfo`](../type-aliases/ToolInfo.md)[]\>

##### Returns

`Promise`\<[`ToolInfo`](../type-aliases/ToolInfo.md)[]\>

---

#### getProviderStatus()

> **getProviderStatus**(`options?`): `Promise`\<[`ProviderStatus`](../type-aliases/ProviderStatus.md)[]\>

Get comprehensive status of all AI providers
Primary method for provider health checking and diagnostics

Bedrock and SageMaker are never called live: their entries come back as
`status: "not-configured"` with `configured: true` and the reason in
`error`. Use `testProvider()` to check either one explicitly.

##### Parameters

###### options?

###### quiet?

`boolean`

##### Returns

`Promise`\<[`ProviderStatus`](../type-aliases/ProviderStatus.md)[]\>

---

#### testProvider()

> **testProvider**(`providerName`): `Promise`\<`boolean`\>

Test a specific AI provider's connectivity and authentication

##### Parameters

###### providerName

`string`

Name of the provider to test

##### Returns

`Promise`\<`boolean`\>

Promise resolving to true if provider is working

---

#### getBestProvider()

> **getBestProvider**(`requestedProvider?`): `Promise`\<`string`\>

Get the best available AI provider based on configuration and availability

##### Parameters

###### requestedProvider?

`string`

Optional preferred provider name

##### Returns

`Promise`\<`string`\>

Promise resolving to the best provider name

---

#### getAvailableProviders()

> **getAvailableProviders**(): `Promise`\<`string`[]\>

Get list of all available AI provider names

##### Returns

`Promise`\<`string`[]\>

Array of supported provider names

---

#### isValidProvider()

> **isValidProvider**(`providerName`): `Promise`\<`boolean`\>

Validate if a provider name is supported

##### Parameters

###### providerName

`string`

Provider name to validate

##### Returns

`Promise`\<`boolean`\>

True if provider name is valid

---

#### getMCPStatus()

> **getMCPStatus**(): `Promise`\<[`MCPStatus`](../type-aliases/MCPStatus.md)\>

Get comprehensive MCP (Model Context Protocol) status information

##### Returns

`Promise`\<[`MCPStatus`](../type-aliases/MCPStatus.md)\>

Promise resolving to MCP status details

---

#### listMCPServers()

> **listMCPServers**(): `Promise`\<[`MCPServerInfo`](../type-aliases/MCPServerInfo.md)[]\>

List all configured MCP servers with their status

##### Returns

`Promise`\<[`MCPServerInfo`](../type-aliases/MCPServerInfo.md)[]\>

Promise resolving to array of MCP server information

---

#### testMCPServer()

> **testMCPServer**(`serverId`): `Promise`\<`boolean`\>

Test connectivity to a specific MCP server

##### Parameters

###### serverId

`string`

ID of the MCP server to test

##### Returns

`Promise`\<`boolean`\>

Promise resolving to true if server is reachable

---

#### hasProviderEnvVars()

> **hasProviderEnvVars**(`providerName`): `Promise`\<`boolean`\>

Check if a provider has the required environment variables configured

##### Parameters

###### providerName

`string`

Name of the provider to check

##### Returns

`Promise`\<`boolean`\>

Promise resolving to true if provider has required env vars

---

#### checkProviderHealth()

> **checkProviderHealth**(`providerName`, `options?`): `Promise`\<\{ `provider`: `string`; `isHealthy`: `boolean`; `isConfigured`: `boolean`; `hasApiKey`: `boolean`; `lastChecked`: `Date`; `error?`: `string`; `warning?`: `string`; `responseTime?`: `number`; `configurationIssues`: `string`[]; `recommendations`: `string`[]; \}\>

Perform comprehensive health check on a specific provider

##### Parameters

###### providerName

`string`

Name of the provider to check

###### options?

Health check options

###### timeout?

`number`

###### includeConnectivityTest?

`boolean`

###### includeModelValidation?

`boolean`

###### cacheResults?

`boolean`

##### Returns

`Promise`\<\{ `provider`: `string`; `isHealthy`: `boolean`; `isConfigured`: `boolean`; `hasApiKey`: `boolean`; `lastChecked`: `Date`; `error?`: `string`; `warning?`: `string`; `responseTime?`: `number`; `configurationIssues`: `string`[]; `recommendations`: `string`[]; \}\>

Promise resolving to detailed health status

---

#### checkAllProvidersHealth()

> **checkAllProvidersHealth**(`options?`): `Promise`\<`object`[]\>

Check health of all supported providers

##### Parameters

###### options?

Health check options

###### timeout?

`number`

###### includeConnectivityTest?

`boolean`

###### includeModelValidation?

`boolean`

###### cacheResults?

`boolean`

##### Returns

`Promise`\<`object`[]\>

Promise resolving to array of health statuses for all providers

---

#### getProviderHealthSummary()

> **getProviderHealthSummary**(): `Promise`\<\{ `total`: `number`; `healthy`: `number`; `configured`: `number`; `hasIssues`: `number`; `healthyProviders`: `string`[]; `unhealthyProviders`: `string`[]; `recommendations`: `string`[]; \}\>

Get a summary of provider health across all supported providers

##### Returns

`Promise`\<\{ `total`: `number`; `healthy`: `number`; `configured`: `number`; `hasIssues`: `number`; `healthyProviders`: `string`[]; `unhealthyProviders`: `string`[]; `recommendations`: `string`[]; \}\>

Promise resolving to health summary statistics

---

#### clearProviderHealthCache()

> **clearProviderHealthCache**(`providerName?`): `Promise`\<`void`\>

Clear provider health cache (useful for re-testing after configuration changes)

##### Parameters

###### providerName?

`string`

Optional specific provider to clear cache for

##### Returns

`Promise`\<`void`\>

---

#### getToolExecutionMetrics()

> **getToolExecutionMetrics**(): `Record`\<`string`, \{ `totalExecutions`: `number`; `successfulExecutions`: `number`; `failedExecutions`: `number`; `successRate`: `number`; `averageExecutionTime`: `number`; `lastExecutionTime`: `number`; `errorCategories`: `Record`\<`string`, `number`\>; \}\>

Get execution metrics for all tools

##### Returns

`Record`\<`string`, \{ `totalExecutions`: `number`; `successfulExecutions`: `number`; `failedExecutions`: `number`; `successRate`: `number`; `averageExecutionTime`: `number`; `lastExecutionTime`: `number`; `errorCategories`: `Record`\<`string`, `number`\>; \}\>

Object with execution metrics for each tool

---

#### setModelAliasConfig()

> **setModelAliasConfig**(`config`): `void`

NL-004: Set model alias/deprecation configuration.
Models in the alias map will be warned, redirected, or blocked based on their action.

##### Parameters

###### config

[`ModelAliasConfig`](../type-aliases/ModelAliasConfig.md)

Model alias configuration with aliases map

##### Returns

`void`

---

#### getToolCircuitBreakerStatus()

> **getToolCircuitBreakerStatus**(): `Record`\<`string`, \{ `state`: `"closed"` \| `"open"` \| `"half-open"`; `failureCount`: `number`; `isHealthy`: `boolean`; \}\>

Get circuit breaker status for all tools

##### Returns

`Record`\<`string`, \{ `state`: `"closed"` \| `"open"` \| `"half-open"`; `failureCount`: `number`; `isHealthy`: `boolean`; \}\>

Object with circuit breaker status for each tool

---

#### resetToolCircuitBreaker()

> **resetToolCircuitBreaker**(`toolName`): `void`

Reset circuit breaker for a specific tool

##### Parameters

###### toolName

`string`

Name of the tool to reset circuit breaker for

##### Returns

`void`

---

#### clearToolExecutionMetrics()

> **clearToolExecutionMetrics**(): `void`

Clear all tool execution metrics

##### Returns

`void`

---

#### getToolHealthReport()

> **getToolHealthReport**(): `Promise`\<\{ `totalTools`: `number`; `healthyTools`: `number`; `unhealthyTools`: `number`; `tools`: `Record`\<`string`, \{ `name`: `string`; `isHealthy`: `boolean`; `metrics`: \{ `totalExecutions`: `number`; `successRate`: `number`; `averageExecutionTime`: `number`; `lastExecutionTime`: `number`; `errorCategories`: `Record`\<`string`, `number`\>; \}; `circuitBreaker`: \{ `state`: `"closed"` \| `"open"` \| `"half-open"`; `failureCount`: `number`; \}; `issues`: `string`[]; `recommendations`: `string`[]; \}\>; \}\>

Get comprehensive tool health report

##### Returns

`Promise`\<\{ `totalTools`: `number`; `healthyTools`: `number`; `unhealthyTools`: `number`; `tools`: `Record`\<`string`, \{ `name`: `string`; `isHealthy`: `boolean`; `metrics`: \{ `totalExecutions`: `number`; `successRate`: `number`; `averageExecutionTime`: `number`; `lastExecutionTime`: `number`; `errorCategories`: `Record`\<`string`, `number`\>; \}; `circuitBreaker`: \{ `state`: `"closed"` \| `"open"` \| `"half-open"`; `failureCount`: `number`; \}; `issues`: `string`[]; `recommendations`: `string`[]; \}\>; \}\>

Detailed health report for all tools

---

#### ensureConversationMemoryInitialized()

> **ensureConversationMemoryInitialized**(): `Promise`\<`boolean`\>

Initialize conversation memory if enabled (public method for explicit initialization)
This is useful for testing or when you want to ensure conversation memory is ready

##### Returns

`Promise`\<`boolean`\>

Promise resolving to true if initialization was successful, false otherwise

---

#### getConversationStats()

> **getConversationStats**(): `Promise`\<[`ConversationMemoryStats`](../type-aliases/ConversationMemoryStats.md)\>

Get conversation memory statistics (public API)

##### Returns

`Promise`\<[`ConversationMemoryStats`](../type-aliases/ConversationMemoryStats.md)\>

---

#### getConversationHistory()

> **getConversationHistory**(`sessionId`): `Promise`\<[`ChatMessage`](../type-aliases/ChatMessage.md)[]\>

Get complete conversation history for a specific session (public API)

##### Parameters

###### sessionId

`string`

The session ID to retrieve history for

##### Returns

`Promise`\<[`ChatMessage`](../type-aliases/ChatMessage.md)[]\>

Array of ChatMessage objects in chronological order, or empty array if session doesn't exist

---

#### clearConversationSession()

> **clearConversationSession**(`sessionId`): `Promise`\<`boolean`\>

Clear conversation history for a specific session (public API)

##### Parameters

###### sessionId

`string`

##### Returns

`Promise`\<`boolean`\>

---

#### clearAllConversations()

> **clearAllConversations**(): `Promise`\<`void`\>

Clear all conversation history (public API)

##### Returns

`Promise`\<`void`\>

---

#### listSessions()

> **listSessions**(`userId?`): `Promise`\<[`SessionListItem`](../type-aliases/SessionListItem.md)[]\>

List all conversation sessions with metadata (public API)

##### Parameters

###### userId?

`string`

Optional user ID to filter sessions (required for Redis storage)

##### Returns

`Promise`\<[`SessionListItem`](../type-aliases/SessionListItem.md)[]\>

Array of session list items with metadata

---

#### exportSession()

> **exportSession**(`sessionId`, `options?`): `Promise`\<[`SessionExport`](../type-aliases/SessionExport.md) \| `null`\>

Export a single session with full history and metadata (public API)

##### Parameters

###### sessionId

`string`

The session ID to export

###### options?

Export options

###### includeMetadata?

`boolean`

###### format?

`"json"` \| `"csv"`

##### Returns

`Promise`\<[`SessionExport`](../type-aliases/SessionExport.md) \| `null`\>

Session export object with full history

---

#### exportAllSessions()

> **exportAllSessions**(`userId?`, `options?`): `Promise`\<[`SessionExport`](../type-aliases/SessionExport.md)[]\>

Export all sessions for a user (public API)

##### Parameters

###### userId?

`string`

Optional user ID (required for Redis storage)

###### options?

Export options

###### includeMetadata?

`boolean`

###### format?

`"json"` \| `"csv"`

##### Returns

`Promise`\<[`SessionExport`](../type-aliases/SessionExport.md)[]\>

Array of session exports

---

#### storeToolExecutions()

> **storeToolExecutions**(`sessionId`, `userId`, `toolCalls`, `toolResults`, `currentTime?`): `Promise`\<`void`\>

Store tool executions in conversation memory if enabled and Redis is configured

##### Parameters

###### sessionId

`string`

Session identifier

###### userId

`string` \| `undefined`

User identifier (optional)

###### toolCalls

`object`[]

Array of tool calls

###### toolResults

`object`[]

Array of tool results

###### currentTime?

`Date`

Date when the tool execution occurred (optional)

##### Returns

`Promise`\<`void`\>

Promise resolving when storage is complete

---

#### isToolExecutionStorageAvailable()

> **isToolExecutionStorageAvailable**(): `boolean`

Check if tool execution storage is available.

Now capability-based rather than Redis-specific: any configured memory
backend implementing `storeToolExecution` qualifies. The old check
required `STORAGE_TYPE === "redis"` AND a Redis manager by class name, so
in-memory sessions reported false and silently skipped tool persistence.

##### Returns

`boolean`

whether the active memory backend can persist tool executions

---

#### getSessionMessages()

> **getSessionMessages**(`sessionId`, `userId?`): `Promise`\<[`ChatMessage`](../type-aliases/ChatMessage.md)[]\>

Get the raw messages array for a session.
Returns the full messages list without context filtering or summarization.

##### Parameters

###### sessionId

`string`

The session ID to retrieve messages for

###### userId?

`string`

##### Returns

`Promise`\<[`ChatMessage`](../type-aliases/ChatMessage.md)[]\>

Array of ChatMessage objects, or empty array if session doesn't exist

---

#### recordConversationTurn()

> **recordConversationTurn**(`options`): `Promise`\<[`RecordConversationTurnResult`](../type-aliases/RecordConversationTurnResult.md)\>

Record one finished turn from a transport that does not go through
generate()/stream() — a voice call — into the same conversation memory
typed chat uses: same key, same manager, same summarization and title
handling, same optional long-term memory write.

Identity is never defaulted: `userId` is required, because typed chat falls
back to a shared placeholder user when it is missing and a spoken turn must
never be filed there. Recording the same `turnId` twice stores it once, so
a caller can retry after an ambiguous failure.

A turn with a blank user message, or a blank response and no tool events,
is not stored (an empty assistant message makes some providers reject the
next request); the result says which. Storage failures throw — the caller
decides whether to retry or to carry on without the turn.

##### Parameters

###### options

[`RecordConversationTurnOptions`](../type-aliases/RecordConversationTurnOptions.md)

##### Returns

`Promise`\<[`RecordConversationTurnResult`](../type-aliases/RecordConversationTurnResult.md)\>

##### Throws

NeuroLinkError (INVALID_PARAMETERS) for a bad sessionId or userId

##### Throws

NeuroLinkError (MISSING_CONFIGURATION) when conversation memory is not enabled

##### Throws

ConversationMemoryError (STORAGE_ERROR) when the store rejects the write

---

#### getConversationSeed()

> **getConversationSeed**(`options`): `Promise`\<[`ConversationSeedMessage`](../type-aliases/ConversationSeedMessage.md)[]\>

The most recent user/assistant messages of a conversation, bounded, for
seeding a model that has no history of its own — a voice model at call
start. Summaries, pinned skills, tool traffic and blank messages are left
out; the oldest messages are dropped first when `maxChars` would be
exceeded. Best effort: a missing conversation, disabled memory or a read
failure yields an empty seed and never throws, because a call must start
either way.

##### Parameters

###### options

[`ConversationSeedOptions`](../type-aliases/ConversationSeedOptions.md)

##### Returns

`Promise`\<[`ConversationSeedMessage`](../type-aliases/ConversationSeedMessage.md)[]\>

---

#### conversationExists()

> **conversationExists**(`options`): `Promise`\<`boolean`\>

Whether a conversation already holds messages under this user. A client
may name the conversation a call appends to; the server accepts the name
only when this is true for the user the session is verified as.

##### Parameters

###### options

###### sessionId

`string`

###### userId

`string`

##### Returns

`Promise`\<`boolean`\>

---

#### setSessionMessages()

> **setSessionMessages**(`sessionId`, `messages`, `userId?`): `Promise`\<`void`\>

Replace the entire messages array for a session.

##### Parameters

###### sessionId

`string`

The session ID to update

###### messages

[`ChatMessage`](../type-aliases/ChatMessage.md)[]

The new messages array

###### userId?

`string`

Optional user ID for scoped Redis key lookup

##### Returns

`Promise`\<`void`\>

---

#### modifyLastAssistantMessage()

> **modifyLastAssistantMessage**(`sessionId`, `transformer`, `userId?`): `Promise`\<`boolean`\>

Modify the last assistant message in a session using a transformer function.
Convenience wrapper around getSessionMessages/setSessionMessages.

##### Parameters

###### sessionId

`string`

The session ID to modify

###### transformer

(`content`) => `string`

Function that receives the last assistant message content and returns the modified content

###### userId?

`string`

Optional user ID for scoped Redis key lookup

##### Returns

`Promise`\<`boolean`\>

true if a message was modified, false if no assistant message was found

---

#### addExternalMCPServer()

> **addExternalMCPServer**(`serverId`, `config`): `Promise`\<[`ExternalMCPOperationResult`](../type-aliases/ExternalMCPOperationResult.md)\<[`ExternalMCPServerInstance`](../type-aliases/ExternalMCPServerInstance.md)\>\>

Add an external MCP server
Automatically discovers and registers tools from the server

##### Parameters

###### serverId

`string`

Unique identifier for the server

###### config

[`MCPServerInfo`](../type-aliases/MCPServerInfo.md)

External MCP server configuration

##### Returns

`Promise`\<[`ExternalMCPOperationResult`](../type-aliases/ExternalMCPOperationResult.md)\<[`ExternalMCPServerInstance`](../type-aliases/ExternalMCPServerInstance.md)\>\>

Operation result with server instance

---

#### removeExternalMCPServer()

> **removeExternalMCPServer**(`serverId`): `Promise`\<[`ExternalMCPOperationResult`](../type-aliases/ExternalMCPOperationResult.md)\<`void`\>\>

Remove an external MCP server
Stops the server and removes all its tools

##### Parameters

###### serverId

`string`

ID of the server to remove

##### Returns

`Promise`\<[`ExternalMCPOperationResult`](../type-aliases/ExternalMCPOperationResult.md)\<`void`\>\>

Operation result

---

#### getExternalMCPServerHealth()

> **getExternalMCPServerHealth**(): [`ExternalMCPServerHealth`](../type-aliases/ExternalMCPServerHealth.md)[]

List all external MCP servers

##### Returns

[`ExternalMCPServerHealth`](../type-aliases/ExternalMCPServerHealth.md)[]

Array of server health information

---

#### listExternalMCPServers()

> **listExternalMCPServers**(): `object`[]

##### Returns

`object`[]

---

#### getExternalMCPServer()

> **getExternalMCPServer**(`serverId`): [`ExternalMCPServerInstance`](../type-aliases/ExternalMCPServerInstance.md) \| `undefined`

Get external MCP server status

##### Parameters

###### serverId

`string`

ID of the server

##### Returns

[`ExternalMCPServerInstance`](../type-aliases/ExternalMCPServerInstance.md) \| `undefined`

Server instance or undefined if not found

---

#### setMcpCallMetaProvider()

> **setMcpCallMetaProvider**(`provider`): `void`

Install the provider of each outgoing external MCP `tools/call`'s
`_meta`, or remove it with `undefined`.

The provider is called once per call sent to an external MCP server (a
resend included), after the arguments were coerced and validated, with
`{ serverId, toolName, args }`. The object it returns is sent as
`params._meta`; returning `undefined` sends no `_meta`. With a provider
installed the arguments are normalised by a JSON round-trip first, so the
`args` it sees (and may sign) are exactly what is sent. A provider that
throws fails the call before anything is sent to the server.

##### Parameters

###### provider

[`McpCallMetaProvider`](../type-aliases/McpCallMetaProvider.md) \| `undefined`

The provider, or `undefined` to remove it

##### Returns

`void`

##### Example

```typescript
neurolink.setMcpCallMetaProvider(({ serverId, toolName, args }) => ({
  "example.com/signature": sign(serverId, toolName, args),
}));
```

---

#### setMcpInputRequiredHandler()

> **setMcpInputRequiredHandler**(`handler`): `void`

Install the handler of an external MCP call whose result asks for input
(`resultType: "input_required"`, a server's form elicitation), or remove
it with `undefined`.

The handler is called with `{ serverId, toolName, args, result, resend,
signal }` and what it returns becomes the call's result. `resend()` sends
the same call again (the call-meta provider is asked again) and returns
that send's result. The time the handler takes is not charged to the
call: the deadlines around it (a model loop's per-tool bound, the turn's
deadline and stall watchdog, an `executeTool` attempt's timeout) are
paused for the wait. Without a handler the `input_required` result is
returned as it is.

##### Parameters

###### handler

[`McpInputRequiredHandler`](../type-aliases/McpInputRequiredHandler.md) \| `undefined`

The handler, or `undefined` to remove it

##### Returns

`void`

##### Example

```typescript
neurolink.setMcpInputRequiredHandler(async ({ result, resend }) => {
  await askThePerson(result);
  return resend();
});
```

---

#### executeExternalMCPTool()

> **executeExternalMCPTool**(`serverId`, `requestedToolName`, `parameters`, `options?`): `Promise`\<`unknown`\>

Execute a tool from an external MCP server

##### Parameters

###### serverId

`string`

ID of the server

###### requestedToolName

`string`

###### parameters

[`JsonObject`](../type-aliases/JsonObject.md)

Tool parameters

###### options?

Execution options. Aborting `abortSignal` withdraws the
call's pending confirmation; a call whose signal has already fired is
never sent to the server and rejects with an abort error, except that
a result already in the tool-result cache for this call is returned
first. A call that needs a human's confirmation never reads that
cache: it asks, and runs when approved. A result that arrives after
the signal fired is dropped. `pauseDeadline` pauses the caller's
deadline while that confirmation (or a server's input form) waits.

###### timeout?

`number`

###### abortSignal?

`AbortSignal`

###### pauseDeadline?

[`PauseDeadline`](../type-aliases/PauseDeadline.md)

###### onToolStart?

() => `void`

###### context?

[`McpCallContext`](../type-aliases/McpCallContext.md)

Whose call this is, for the call-meta provider and the
input-required handler. Ids given here win over the running turn's.

##### Returns

`Promise`\<`unknown`\>

Tool execution result

---

#### getExternalMCPTools()

> **getExternalMCPTools**(): [`ExternalMCPToolInfo`](../type-aliases/ExternalMCPToolInfo.md)[]

Get all tools from external MCP servers

##### Returns

[`ExternalMCPToolInfo`](../type-aliases/ExternalMCPToolInfo.md)[]

Array of external tool information

---

#### getExternalMCPServerTools()

> **getExternalMCPServerTools**(`serverId`): [`ExternalMCPToolInfo`](../type-aliases/ExternalMCPToolInfo.md)[]

Get tools from a specific external MCP server

##### Parameters

###### serverId

`string`

ID of the server

##### Returns

[`ExternalMCPToolInfo`](../type-aliases/ExternalMCPToolInfo.md)[]

Array of tool information for the server

---

#### testExternalMCPConnection()

> **testExternalMCPConnection**(`config`): `Promise`\<[`BatchOperationResult`](../type-aliases/BatchOperationResult.md)\>

Test connection to an external MCP server

##### Parameters

###### config

[`MCPServerInfo`](../type-aliases/MCPServerInfo.md)

Server configuration to test

##### Returns

`Promise`\<[`BatchOperationResult`](../type-aliases/BatchOperationResult.md)\>

Test result with connection status

---

#### getExternalMCPStatistics()

> **getExternalMCPStatistics**(): `object`

Get external MCP server manager statistics

##### Returns

`object`

Statistics about external servers and tools

###### totalServers

> **totalServers**: `number`

###### connectedServers

> **connectedServers**: `number`

###### failedServers

> **failedServers**: `number`

###### totalTools

> **totalTools**: `number`

###### totalConnections

> **totalConnections**: `number`

###### totalErrors

> **totalErrors**: `number`

---

#### shutdownExternalMCPServers()

> **shutdownExternalMCPServers**(): `Promise`\<`void`\>

Shutdown all external MCP servers
Called automatically on process exit

##### Returns

`Promise`\<`void`\>

---

#### getElicitationManager()

> **getElicitationManager**(): `Promise`\<`any`\>

Get the global elicitation manager for interactive tool input
Elicitation allows tools to request additional information from users during execution

##### Returns

`Promise`\<`any`\>

The global ElicitationManager instance

##### Example

```typescript
const elicitationManager = neurolink.getElicitationManager();

// Register a handler for confirmations
elicitationManager.registerHandler(async (request) => {
  if (request.type === "confirmation") {
    const answer = await askUser(request.message);
    return { confirmed: answer === "yes" };
  }
});
```

---

#### registerElicitationHandler()

> **registerElicitationHandler**(`handler`): `Promise`\<`void`\>

Register an elicitation handler for interactive tool input
Handlers are called when tools need user input during execution

##### Parameters

###### handler

(`request`) => `Promise`\<`unknown`\>

Function to handle elicitation requests

##### Returns

`Promise`\<`void`\>

##### Example

```typescript
neurolink.registerElicitationHandler(async (request) => {
  switch (request.type) {
    case "confirmation":
      return { confirmed: await confirmWithUser(request.message) };
    case "text":
      return { value: await promptUser(request.message) };
    case "select":
      return { value: await selectFromOptions(request.options) };
  }
});
```

---

#### getMultiServerManager()

> **getMultiServerManager**(): `Promise`\<`any`\>

Get the multi-server manager for load balancing and coordination
Allows managing multiple MCP servers with failover and load balancing

##### Returns

`Promise`\<`any`\>

The global MultiServerManager instance

##### Example

```typescript
const multiServer = neurolink.getMultiServerManager();

// Create a server group with load balancing
await multiServer.createServerGroup("ai-tools", {
  servers: ["openai-server", "anthropic-server"],
  strategy: "round-robin",
});
```

---

#### getEnhancedToolDiscovery()

> **getEnhancedToolDiscovery**(): `Promise`\<`any`\>

Get the enhanced tool discovery service
Provides advanced search, filtering, and compatibility checking for tools

##### Returns

`Promise`\<`any`\>

EnhancedToolDiscovery instance

##### Example

```typescript
const discovery = neurolink.getEnhancedToolDiscovery();

// Search for tools by criteria
const results = await discovery.searchTools({
  category: "data-processing",
  capabilities: ["streaming", "batch"],
  minReliability: 0.9,
});
```

---

#### getMCPRegistryClient()

> **getMCPRegistryClient**(): `Promise`\<`any`\>

Get the MCP registry client for discovering servers from registries
Supports multiple registry sources (official, community, custom)

##### Returns

`Promise`\<`any`\>

The global MCPRegistryClient instance

##### Example

```typescript
const registryClient = neurolink.getMCPRegistryClient();

// Search for servers
const servers = await registryClient.searchServers({
  query: "database",
  categories: ["data", "storage"],
});

// Get a well-known server config
const githubServer = registryClient.getWellKnownServer("github");
```

---

#### exposeAgentAsTool()

> **exposeAgentAsTool**(`agent`, `options?`): `Promise`\<[`ExposureResult`](../type-aliases/ExposureResult.md)\>

Expose a NeuroLink agent as an MCP tool
This allows agents to be called by other systems via MCP

##### Parameters

###### agent

The agent to expose (must include id, name, description, and execute)

###### id

`string`

###### name

`string`

###### description

`string`

###### execute

(`params`, `context?`) => `Promise`\<`unknown`\>

###### options?

Exposure configuration options (prefix, defaultAnnotations, etc.)

###### prefix?

`string`

###### includeMetadataInDescription?

`boolean`

###### wrapWithContext?

`boolean`

###### executionTimeout?

`number`

###### enableLogging?

`boolean`

##### Returns

`Promise`\<[`ExposureResult`](../type-aliases/ExposureResult.md)\>

The exposed tool definition

##### Example

```typescript
const agent = {
  id: 'my-agent',
  name: 'My Agent',
  description: 'An agent that processes data',
  execute: async (params) => { ... }
};
const tool = await neurolink.exposeAgentAsTool(agent, {
  prefix: 'agent_'
});
```

---

#### exposeWorkflowAsTool()

> **exposeWorkflowAsTool**(`workflow`, `options?`): `Promise`\<[`ExposureResult`](../type-aliases/ExposureResult.md)\>

Expose a workflow as an MCP tool
This allows workflows to be called by other systems via MCP

##### Parameters

###### workflow

The workflow to expose (must include id, name, description, and execute)

###### id

`string`

###### name

`string`

###### description

`string`

###### execute

(`params`, `context?`) => `Promise`\<`unknown`\>

###### steps?

`object`[]

###### options?

Exposure configuration options (prefix, defaultAnnotations, etc.)

###### prefix?

`string`

###### includeMetadataInDescription?

`boolean`

###### wrapWithContext?

`boolean`

###### executionTimeout?

`number`

###### enableLogging?

`boolean`

##### Returns

`Promise`\<[`ExposureResult`](../type-aliases/ExposureResult.md)\>

The exposed tool definition

##### Example

```typescript
const workflow = {
  id: 'data-pipeline',
  name: 'Data Pipeline',
  description: 'Runs the data processing pipeline',
  execute: async (params) => { ... }
};
const tool = await neurolink.exposeWorkflowAsTool(workflow, {
  prefix: 'workflow_'
});
```

---

#### getToolIntegrationManager()

> **getToolIntegrationManager**(): `Promise`\<`any`\>

Get the tool integration manager for middleware and elicitation
Provides advanced tool wrapping with confirmation, timeout, retry, etc.

##### Returns

`Promise`\<`any`\>

The global ToolIntegrationManager instance

##### Example

```typescript
const integration = neurolink.getToolIntegrationManager();

// Register a tool with middleware
integration.registerTool(myTool, {
  timeout: 30000,
  retries: 3,
  requireConfirmation: true,
});
```

---

#### convertToolsToMCPFormat()

> **convertToolsToMCPFormat**(`tools`, `options?`): `Promise`\<`any`\>

Convert NeuroLink tools to MCP format
Useful for exposing local tools to external MCP clients

##### Parameters

###### tools

`object`[]

Array of NeuroLink tool definitions

###### options?

Conversion options

###### namespacePrefix?

`string`

##### Returns

`Promise`\<`any`\>

Array of MCP-formatted tools

##### Example

```typescript
const mcpTools = neurolink.convertToolsToMCPFormat([
  { name: "myTool", description: "Does something", execute: async () => {} },
]);
```

---

#### convertToolsFromMCPFormat()

> **convertToolsFromMCPFormat**(`tools`, `options?`): `Promise`\<`any`\>

Convert MCP tools to NeuroLink format
Useful for importing tools from external MCP servers

##### Parameters

###### tools

`object`[]

Array of MCP tool definitions

###### options?

Conversion options

###### removeNamespacePrefix?

`string`

##### Returns

`Promise`\<`any`\>

Array of NeuroLink-formatted tools

##### Example

```typescript
const neurolinkTools = neurolink.convertToolsFromMCPFormat(externalTools, {
  removeNamespacePrefix: "external_",
});
```

---

#### getToolAnnotations()

> **getToolAnnotations**(`toolName`): `Promise`\<\{ `annotations`: [`MCPToolAnnotations`](../type-aliases/MCPToolAnnotations.md); `summary`: `string`; \} \| `null`\>

Get tool annotations and safety information
Provides insights about tool behavior, safety levels, and retry-ability

##### Parameters

###### toolName

`string`

Name of the tool to analyze

##### Returns

`Promise`\<\{ `annotations`: [`MCPToolAnnotations`](../type-aliases/MCPToolAnnotations.md); `summary`: `string`; \} \| `null`\>

Tool annotation summary

##### Example

```typescript
const annotations = await neurolink.getToolAnnotations("deleteFile");
// Returns: { destructive: true, requiresConfirmation: true, safeToRetry: false }
```

---

#### createEvaluationPipeline()

> **createEvaluationPipeline**(`configOrPreset`): `Promise`\<[`EvaluationPipeline`](EvaluationPipeline.md)\>

Create an evaluation pipeline with the specified configuration or preset.
Pipelines orchestrate multiple scorers to evaluate AI responses comprehensively.

##### Parameters

###### configOrPreset

`"minimal"` \| [`PipelineConfig`](../type-aliases/PipelineConfig.md) \| `"quality"` \| `"codeGeneration"` \| `"summarization"` \| `"safety"` \| `"rag"` \| `"comprehensive"` \| `"customerSupport"`

Pipeline configuration object or preset name

##### Returns

`Promise`\<[`EvaluationPipeline`](EvaluationPipeline.md)\>

Initialized evaluation pipeline

##### Examples

```typescript
const neurolink = new NeuroLink();
const pipeline = await neurolink.createEvaluationPipeline("rag");
const result = await pipeline.execute({
  query: "What is the capital of France?",
  response: "Paris is the capital of France.",
  context: ["France is a country in Europe. Paris is its capital."],
});
console.log(result.overallScore, result.passed);
```

```typescript
const pipeline = await neurolink.createEvaluationPipeline({
  name: "custom-quality",
  scorers: [
    { id: "toxicity", config: { threshold: 0.9 } },
    { id: "hallucination", config: { weight: 1.5 } },
    { id: "answer-relevancy" },
  ],
  aggregation: { method: "weighted" },
  passThreshold: 0.8,
});
```

---

#### decide()

> **decide**(`options`): `Promise`\<[`DecisionResult`](../type-aliases/DecisionResult.md)\>

Run the `decide` inference type: evaluate a `state` against a batch of
named, typed questions and get one typed answer each.

This is NOT [NeuroLink.evaluate](#evaluate), which scores an already-generated
response with RAGAS scorers. `decide` calls a decision model — one that
emits no text at all and returns calibrated, typed judgements your code
can branch on.

**Batch, never fan out.** On a decision model, latency is flat in
question count (measured: 1 question 393ms, 400 questions 465ms) while
concurrent requests queue. Put every question you might need into one
call — speculative questions are nearly free, a second round trip is not.

A `choice` answer carries the full probability distribution, so one
question over N options also ranks all N.

##### Parameters

###### options

[`DecisionOptions`](../type-aliases/DecisionOptions.md)

##### Returns

`Promise`\<[`DecisionResult`](../type-aliases/DecisionResult.md)\>

##### Example

```typescript
const result = await neurolink.decide({
  state: ticketText,
  questions: {
    team: {
      type: "choice",
      instructions: "Which team should handle this?",
      criteria: { billing: "Payments", technical: "Bugs", sales: "Pricing" },
    },
    urgent: { type: "boolean", instructions: "Is this urgent?" },
  },
});
const team = readDecisionChoice(result.answers, "team");
if (team && team.confidence > 0.7) {
  assign(team.choice);
}
```

##### Throws

when no decision provider is configured, or the call fails

---

#### decisionLimits()

> **decisionLimits**(`query?`): [`DecisionLimitsReading`](../type-aliases/DecisionLimitsReading.md) \| `null`

What the decision provider can read, resolved for one model — the same
figures the pre-flight refusal compares against, so a host can size the
questions it adds through `decisionHooks` (or a state it is about to
send) before the call instead of after the refusal.

Provider resolution is `decide()`'s; the model is `query.model`, else
the model `decide()` would send (see `registeredDecisionModel`); the
per-model entry is flattened over the base. `enforcedLocally` says
whether NeuroLink refuses an over-limit request itself (Laya) or only
reports the server's ceiling (TypeSafe, whose limits are advisory).

Returns null when no decision provider is configured and none is named —
parity with `tryDecide` — and for a provider that declares no limits.
A named provider is read whether or not it is configured: its limits are
facts about the model, not about this host's credentials.

##### Parameters

###### query?

[`DecisionLimitsQuery`](../type-aliases/DecisionLimitsQuery.md)

##### Returns

[`DecisionLimitsReading`](../type-aliases/DecisionLimitsReading.md) \| `null`

---

#### tryDecide()

> **tryDecide**(`options`): `Promise`\<[`DecisionResult`](../type-aliases/DecisionResult.md) \| `null`\>

Fail-open [NeuroLink.decide](#decide): returns null on any failure instead
of throwing.

This is the contract every internal consumer relies on. A decision model
that is unconfigured, slow, rate-limited or down must never change
NeuroLink's observable behaviour — the caller falls back to whatever it
did before the decision was available.

It also takes more questions than a provider's per-request cap: the map is
split at the cap, the batches run a few at a time, and the answers come
back joined. A batch that fails costs only its own answers, which every
consumer already reads as "no decision"; null comes back only when every
batch failed. `decide()` itself stays strict and refuses an over-cap request.

A request stamped with a `site` — every built-in consumer stamps its own,
so a `RAGPipeline` or `ClassifierRouter` a host wired to this method gets
the same treatment as NeuroLink's internal ones — also runs the host's
`decisionHooks` and emits `decision:before` / `decision:after`.

##### Parameters

###### options

[`DecisionCallerOptions`](../type-aliases/DecisionCallerOptions.md)

##### Returns

`Promise`\<[`DecisionResult`](../type-aliases/DecisionResult.md) \| `null`\>

---

#### transcribe()

> **transcribe**(`options`): `Promise`\<[`TranscribeResult`](../type-aliases/TranscribeResult.md)\>

Transcribe a recording to text through any STT provider, with the
optional layers that make self-hosted engines usable: a dictionary of
names and jargon (sent to the engine as context, then repaired after the
fact behind a `tryDecide` guard), an LLM rewrite, a second-opinion
engine, and a fallback engine for audio the primary cannot read.

The provider defaults to the instance's `stt.provider`, then
`NEUROLINK_STT_PROVIDER`, then the first configured STT provider, then
the built-in local engine, so an instance with no STT configuration
still transcribes. Per-call options and `credentials.stt` beat the
instance's (`stt`, `credentials.stt`), which beat the environment.

##### Parameters

###### options

[`TranscribeOptions`](../type-aliases/TranscribeOptions.md)

##### Returns

`Promise`\<[`TranscribeResult`](../type-aliases/TranscribeResult.md)\>

##### Example

```typescript
const result = await neurolink.transcribe({
  audio: "./meeting.wav",
  dictionary: [{ term: "NeuroLink", heardAs: ["neural link"] }],
});
console.log(result.text, result.engine.provider, result.steps);
```

##### Throws

STTError when the audio cannot be read, the provider is unknown,
or the engine fails with no fallback that covers errors

---

#### transcribeStream()

> **transcribeStream**(`options`): `AsyncIterable`\<[`TranscribeStreamEvent`](../type-aliases/TranscribeStreamEvent.md)\>

Transcribe a live stream of PCM16LE frames. Engines with a native stream
use it; every other engine is streamed through the chunked adapter
(energy-gated utterances, rolling re-transcription, LocalAgreement
commits). Emits `interim`, `final`, `corrected` and the other
[TranscribeStreamEvent](../type-aliases/TranscribeStreamEvent.md)s; the same correction, fallback and
provider rules as [NeuroLink.transcribe](#transcribe) apply per utterance.

##### Parameters

###### options

[`TranscribeStreamOptions`](../type-aliases/TranscribeStreamOptions.md)

##### Returns

`AsyncIterable`\<[`TranscribeStreamEvent`](../type-aliases/TranscribeStreamEvent.md)\>

##### Example

```typescript
for await (const event of neurolink.transcribeStream({ audio: micFrames })) {
  if (event.type === "final") console.log(event.text);
}
```

---

#### evaluate()

> **evaluate**(`input`, `options?`): `Promise`\<[`PipelineResult`](../type-aliases/PipelineResult.md)\>

Evaluate an AI response using the specified pipeline or scorers.
This is a convenience method that creates a pipeline and executes it in one call.

##### Parameters

###### input

[`ScorerInput`](../type-aliases/ScorerInput.md)

Scorer input containing query, response, and optional context

###### options?

Evaluation options including pipeline preset or custom scorers

###### pipeline?

`"minimal"` \| `"quality"` \| `"codeGeneration"` \| `"summarization"` \| `"safety"` \| `"rag"` \| `"comprehensive"` \| `"customerSupport"`

Pipeline preset to use

###### scorers?

`string`[]

Specific scorers to use (alternative to pipeline)

###### passThreshold?

`number`

Pass threshold override (0-1)

###### executionMode?

`"parallel"` \| `"sequential"`

Execution mode

###### correlationId?

`string`

Correlation ID for tracing

###### timeoutMs?

`number`

Overall evaluation timeout in milliseconds

##### Returns

`Promise`\<[`PipelineResult`](../type-aliases/PipelineResult.md)\>

Evaluation pipeline result with scores and pass/fail status

##### Examples

```typescript
const neurolink = new NeuroLink();
const result = await neurolink.evaluate(
  {
    query: "Explain quantum computing",
    response: "Quantum computing uses qubits...",
  },
  { pipeline: "quality" },
);
console.log(`Score: ${result.overallScore}, Passed: ${result.passed}`);
```

```typescript
const result = await neurolink.evaluate(
  {
    query: "What causes rain?",
    response: "Rain is caused by water vapor...",
    context: ["The water cycle involves evaporation..."],
  },
  { scorers: ["hallucination", "faithfulness", "answer-relevancy"] },
);
```

```typescript
const result = await neurolink.evaluate(
  {
    query: "Who wrote Hamlet?",
    response: "Shakespeare wrote Hamlet in 1600.",
    context: ["William Shakespeare wrote Hamlet around 1600-1601."],
    groundTruth: "William Shakespeare",
  },
  { pipeline: "rag" },
);
```

---

#### score()

> **score**(`scorerId`, `input`, `config?`): `Promise`\<[`ScoreResult`](../type-aliases/ScoreResult.md)\>

Score a response using a single scorer.
Useful for quick, targeted evaluations without the overhead of a full pipeline.

##### Parameters

###### scorerId

`string`

The ID of the scorer to use (e.g., 'toxicity', 'hallucination')

###### input

[`ScorerInput`](../type-aliases/ScorerInput.md)

Scorer input containing query, response, and optional context

###### config?

[`ScorerConfig`](../type-aliases/ScorerConfig.md)

Optional scorer configuration overrides

##### Returns

`Promise`\<[`ScoreResult`](../type-aliases/ScoreResult.md)\>

Score result with value, reasoning, and pass/fail status

##### Examples

```typescript
const neurolink = new NeuroLink();
const result = await neurolink.score("toxicity", {
  query: "",
  response: "This is a helpful response about cooking recipes.",
});
console.log(`Toxicity Score: ${result.score}/10, Passed: ${result.passed}`);
```

```typescript
const result = await neurolink.score("hallucination", {
  query: "What year was the Eiffel Tower built?",
  response: "The Eiffel Tower was built in 1889.",
  context: ["The Eiffel Tower was constructed from 1887-1889."],
});
console.log(`Score: ${result.score}, Reasoning: ${result.reasoning}`);
```

```typescript
const result = await neurolink.score(
  "faithfulness",
  {
    query: "Summarize the article",
    response: "The article discusses...",
    context: ["Article content here..."],
  },
  { threshold: 0.85, weight: 1.5 },
);
```

---

#### getAvailableScorers()

> **getAvailableScorers**(`options?`): `Promise`\<[`ScorerMetadata`](../type-aliases/ScorerMetadata.md)[]\>

Get a list of all available scorers and their metadata.
Useful for discovering what evaluation capabilities are available.

##### Parameters

###### options?

Filter options

###### category?

[`ScorerCategory`](../type-aliases/ScorerCategory.md)

Filter by category

###### type?

[`ScorerType`](../type-aliases/ScorerType.md)

Filter by type

##### Returns

`Promise`\<[`ScorerMetadata`](../type-aliases/ScorerMetadata.md)[]\>

Array of scorer metadata

##### Examples

```typescript
const neurolink = new NeuroLink();
const scorers = await neurolink.getAvailableScorers();
for (const scorer of scorers) {
  console.log(`${scorer.id}: ${scorer.description} (${scorer.type})`);
}
```

```typescript
const safetyScorers = await neurolink.getAvailableScorers({
  category: "safety",
});
console.log(
  "Safety scorers:",
  safetyScorers.map((s) => s.id),
);
```

```typescript
const ruleBasedScorers = await neurolink.getAvailableScorers({
  type: "rule",
});
```

---

#### getEvaluationPresets()

> **getEvaluationPresets**(): `Promise`\<`string`[]\>

Get a list of available evaluation pipeline presets.
Presets are pre-configured pipelines for common evaluation scenarios.

##### Returns

`Promise`\<`string`[]\>

Array of preset names

##### Example

```typescript
const neurolink = new NeuroLink();
const presets = await neurolink.getEvaluationPresets();
console.log("Available presets:", presets);
// Output: ['safety', 'rag', 'quality', 'comprehensive', 'minimal', ...]
```

---

#### getEvaluationPreset()

> **getEvaluationPreset**(`presetName`): `Promise`\<[`PipelineConfig`](../type-aliases/PipelineConfig.md)\>

Get details of a specific evaluation preset.

##### Parameters

###### presetName

`"minimal"` \| `"quality"` \| `"codeGeneration"` \| `"summarization"` \| `"safety"` \| `"rag"` \| `"comprehensive"` \| `"customerSupport"`

Name of the preset

##### Returns

`Promise`\<[`PipelineConfig`](../type-aliases/PipelineConfig.md)\>

Pipeline configuration for the preset

##### Example

```typescript
const neurolink = new NeuroLink();
const ragPreset = await neurolink.getEvaluationPreset("rag");
console.log(
  "RAG preset scorers:",
  ragPreset.scorers.map((s) => s.id),
);
console.log("Pass threshold:", ragPreset.passThreshold);
```

---

#### createAgent()

> **createAgent**(`definition`): `Promise`\<[`Agent`](Agent.md)\>

Create an Agent instance for multi-agent orchestration.

Agents are specialized AI entities with defined instructions, tools, and behavior.
They can be composed into networks for complex task orchestration.

##### Parameters

###### definition

[`AgentDefinition`](../type-aliases/AgentDefinition.md)

Agent definition specifying behavior and capabilities

##### Returns

`Promise`\<[`Agent`](Agent.md)\>

A new Agent instance

##### Example

```typescript
const researcher = neurolink.createAgent({
  id: "researcher",
  name: "Research Agent",
  description: "Searches and analyzes information from various sources",
  instructions:
    "You are a research assistant. Search thoroughly and cite sources.",
  tools: ["websearchGrounding", "readFile"],
  model: "gpt-4o",
});

const result = await researcher.execute("Find recent AI breakthroughs");
```

##### See

- [AgentDefinition](../type-aliases/AgentDefinition.md) for definition options
- [Agent](Agent.md) for agent methods

##### Since

8.38.0

---

#### createNetwork()

> **createNetwork**(`config`): `Promise`\<[`AgentNetwork`](AgentNetwork.md)\>

Create an AgentNetwork for multi-agent orchestration.

Networks coordinate multiple agents, workflows, and tools with intelligent
LLM-powered routing. The router agent analyzes tasks and delegates to
the most appropriate primitive.

##### Parameters

###### config

[`AgentNetworkConfig`](../type-aliases/AgentNetworkConfig.md)

Network configuration with agents, workflows, and routing settings

##### Returns

`Promise`\<[`AgentNetwork`](AgentNetwork.md)\>

A new AgentNetwork instance

##### Example

```typescript
const network = neurolink.createNetwork({
  name: "Content Team",
  description: "Collaborative content creation pipeline",
  agents: [
    {
      id: "researcher",
      name: "Researcher",
      description: "Finds and verifies information",
      instructions: "Research topics thoroughly...",
    },
    {
      id: "writer",
      name: "Writer",
      description: "Creates engaging content",
      instructions: "Write clear, engaging content...",
    },
    {
      id: "editor",
      name: "Editor",
      description: "Reviews and improves content",
      instructions: "Review for clarity and accuracy...",
    },
  ],
  router: {
    model: "gpt-4o",
    confidenceThreshold: 0.7,
  },
});

const result = await network.execute({
  message: "Write an article about quantum computing",
});
```

##### See

- [AgentNetworkConfig](../type-aliases/AgentNetworkConfig.md) for configuration options
- [AgentNetwork](AgentNetwork.md) for network methods

##### Since

8.38.0

---

#### createWorkerInstance()

> **createWorkerInstance**(`options?`): `NeuroLink`

Create a worker-mode NeuroLink instance for sub-agent execution.

Worker mode is the framework-provided version of the config block every
consumer used to copy by hand: conversation memory OFF, orchestration
OFF, observability inherited from this instance (worker spans join the
host's tracer provider), credentials inherited, the host's tool registry shared (so
worker tool calls reuse the host's connections), and an internal log
bridge attached with a caller-supplied tag.

Dispose the worker (`worker.dispose()`) when done — `runIsolatedAgent`
does this automatically in a `finally`.

##### Parameters

###### options?

[`WorkerInstanceOptions`](../type-aliases/WorkerInstanceOptions.md)

Worker options (log tag/sink, registry sharing, config)

##### Returns

`NeuroLink`

A new worker-mode NeuroLink instance

##### See

[WorkerInstanceOptions](../type-aliases/WorkerInstanceOptions.md)

---

#### runIsolatedAgent()

> **runIsolatedAgent**(`definition`, `input`, `options?`): `Promise`\<[`AgentRunOutcome`](../type-aliases/AgentRunOutcome.md)\>

Run an isolated sub-agent: a worker instance (see
[createWorkerInstance](#createworkerinstance)) executes a tool-using research pass under
the turn budget (wrap-up nudge, stall watchdog, honest `stopReason`),
then an extraction pass ALWAYS runs tools-off on its own timeout with a
structured-recovery ladder and corrective re-asks. A non-empty execution
record never produces an empty result (mechanical digest fallback), a
parent `abortSignal` stops everything cleanly, and `options.leg` enables
leashed mode with TTL'd resume handles ([continueAgent](#continueagent) /
[stopAgent](#stopagent)).

##### Parameters

###### definition

[`IsolatedAgentDefinition`](../type-aliases/IsolatedAgentDefinition.md)

Agent definition (+ optional structured extraction)

###### input

`string` \| `Record`\<`string`, `unknown`\>

Task input: string or structured object

###### options?

[`AgentRunOptions`](../type-aliases/AgentRunOptions.md)

Run options (abort, overrides, tool context, events, leg)

##### Returns

`Promise`\<[`AgentRunOutcome`](../type-aliases/AgentRunOutcome.md)\>

The run outcome

##### See

- [IsolatedAgentDefinition](../type-aliases/IsolatedAgentDefinition.md)
- [AgentRunOptions](../type-aliases/AgentRunOptions.md)
- [AgentRunOutcome](../type-aliases/AgentRunOutcome.md)

---

#### continueAgent()

> **continueAgent**(`handle`, `guidance?`): `Promise`\<[`AgentRunOutcome`](../type-aliases/AgentRunOutcome.md)\>

Resume a leashed isolated-agent run by handle. `guidance`, when given,
is appended as a user turn before the next leg — the supervisor's
re-steering channel. An expired handle returns its tombstoned final
outcome exactly once.

##### Parameters

###### handle

`string`

Handle from an `in_progress` [AgentRunOutcome](../type-aliases/AgentRunOutcome.md)

###### guidance?

`string`

Optional supervisor guidance for the next leg

##### Returns

`Promise`\<[`AgentRunOutcome`](../type-aliases/AgentRunOutcome.md)\>

The next leg's outcome (or the final outcome)

---

#### stopAgent()

> **stopAgent**(`handle`): `Promise`\<[`AgentRunOutcome`](../type-aliases/AgentRunOutcome.md)\>

Stop a leashed isolated-agent run: dispose its worker and return the
final outcome (mechanical digest over everything gathered so far).

##### Parameters

###### handle

`string`

Handle from an `in_progress` [AgentRunOutcome](../type-aliases/AgentRunOutcome.md)

##### Returns

`Promise`\<[`AgentRunOutcome`](../type-aliases/AgentRunOutcome.md)\>

The final outcome

---

#### registerAgentTool()

> **registerAgentTool**(`definition`, `options?`): `Promise`\<\{ `name`: `string`; \}\>

Register an isolated agent as a delegation tool on THIS instance, so
its existing generate() loop can delegate — no second router generate.
Framework policy (per-turn caps, depth withholding, a process-wide
concurrency pool with queue timeout) is enforced in the loop itself,
and every refusal carries its recovery instruction in the error text.

##### Parameters

###### definition

[`IsolatedAgentDefinition`](../type-aliases/IsolatedAgentDefinition.md)

Agent definition (+ optional structured extraction)

###### options?

[`AgentToolRegistrationOptions`](../type-aliases/AgentToolRegistrationOptions.md)

Registration options (name, caps, depth, pool, leg)

##### Returns

`Promise`\<\{ `name`: `string`; \}\>

The registered tool name

##### See

[AgentToolRegistrationOptions](../type-aliases/AgentToolRegistrationOptions.md)

---

#### registerTaskTools()

> **registerTaskTools**(): `void`

Register the task CHECKLIST toolset — `tasks_create`, `tasks_update`,
`tasks_list` — on this instance (TodoWrite-style planning for a
long-running run). Opt-in and idempotent: existing callers see no new
tools until they ask for them.

The checklist is session state, not conversation state: it lives outside
the message list, so summarization/compaction cannot lose it, and every
tool result returns the whole list so the model re-anchors for free after
a compaction. Read the same state from host code with
[getTaskState](#gettaskstate) — that is all a completeness gate needs.

Sessions come from the tool execution context. Call
`setToolContext({ sessionId })` (or run the agent through
`runIsolatedAgent`, which stamps one) so the checklist has a stable
identity; a model tool call with no session anywhere falls back to a
single default checklist per instance rather than one per call. A DIRECT
`executeTool("tasks_create", …)` call should pass
`authContext: { sessionId }` — the tool registry otherwise mints a fresh
id for that one call.

##### Returns

`void`

##### See

[getTaskState](#gettaskstate) for the host-side read

---

#### getTaskState()

> **getTaskState**(`sessionId?`): [`ChecklistState`](../type-aliases/ChecklistState.md)

Read a session's task checklist — synchronous, so a completeness gate is
one line of host code:
`getTaskState(id).items.filter(i => i.status === "pending")`.

Never throws: an unknown session simply has an empty checklist. Omit
`sessionId` to read the session the tools would currently write to (the
instance's tool-context session, or its default checklist).

##### Parameters

###### sessionId?

`string`

##### Returns

[`ChecklistState`](../type-aliases/ChecklistState.md)

---

#### clearTaskState()

> **clearTaskState**(`sessionId?`): `boolean`

Drop a session's checklist. Returns whether there was one to drop.
Omit `sessionId` to clear the session the tools currently write to.

##### Parameters

###### sessionId?

`string`

##### Returns

`boolean`

---

#### registerDelegationTools()

> **registerDelegationTools**(`options?`): `void`

Register the background-delegation toolset — `delegate_task` and
`collect_results` — on this instance. Opt-in and idempotent: existing
callers see no new tools until they ask for them.

Delegation through [registerAgentTool](#registeragenttool) is synchronous — the loop
blocks on each worker. These tools make it asynchronous: `delegate_task`
returns a `workerId` at once and the agent keeps working, then
`collect_results` claims whichever worker finished FIRST. Concurrency is
bounded by the same process-wide pool `registerAgentTool` uses (raised,
never lowered, by `maxConcurrent`), each worker's FULL report is banked to
a file via [bankArtifact](#bankartifact), and the outstanding counts ride along in
every `tasks_list` result so the agent learns a worker landed without
polling.

##### Parameters

###### options?

[`DelegateRegistrationOptions`](../type-aliases/DelegateRegistrationOptions.md)

Depth ceiling, pool raise, and queue wait

##### Returns

`void`

##### See

- [spawnDelegate](#spawndelegate) for the host-side spawn
- [collectDelegates](#collectdelegates) for the host-side collect

---

#### spawnDelegate()

> **spawnDelegate**(`options`): `Promise`\<[`DelegateHandle`](../type-aliases/DelegateHandle.md)\>

Start a background worker and get its handle immediately — before it has
run anything, and long before it finishes.

The worker runs through [runIsolatedAgent](#runisolatedagent): a fresh session on a
worker instance sharing THIS instance's tool registry (so live MCP
connections are reused), waste detection, honest stop reasons. Its
complete report is banked when it settles; the outcome you collect carries
a bounded summary plus the read-back call for the rest.

##### Parameters

###### options

[`DelegateSpawnOptions`](../type-aliases/DelegateSpawnOptions.md)

Task, scope, context, tool allowlist, budgets

##### Returns

`Promise`\<[`DelegateHandle`](../type-aliases/DelegateHandle.md)\>

The worker id, spawn time, and whether it is queued for a slot

##### Example

```typescript
const a = await neurolink.spawnDelegate({ task: "Audit the auth changes" });
const b = await neurolink.spawnDelegate({ task: "Review the migrations" });
// …keep working…
const first = await neurolink.collectDelegates({ mode: "any" });
```

##### Throws

when the task is empty or the caller is at the depth ceiling

---

#### collectDelegates()

> **collectDelegates**(`request`): `Promise`\<[`DelegateCollectResult`](../type-aliases/DelegateCollectResult.md)\>

Claim finished background workers — in COMPLETION order, which has nothing
to do with spawn order. Each outcome is handed out exactly once.

##### Parameters

###### request

[`DelegateCollectRequest`](../type-aliases/DelegateCollectRequest.md)

`{ mode: "any" | "all" }` or `{ workerId }`, plus `waitMs`

##### Returns

`Promise`\<[`DelegateCollectResult`](../type-aliases/DelegateCollectResult.md)\>

Claimed outcomes plus what is still pending/ready

---

#### cancelDelegates()

> **cancelDelegates**(`workerId?`): `Promise`\<`number`\>

Cancel background workers: one by id, or every outstanding worker this
instance spawned. Cancelled workers still settle into a claimable outcome
saying so.

##### Parameters

###### workerId?

`string`

Cancel just this worker; omit to cancel all

##### Returns

`Promise`\<`number`\>

How many workers were cancelled

---

#### getArtifactStore()

> **getArtifactStore**(): [`ArtifactStore`](../type-aliases/ArtifactStore.md)

This instance's artifact store, created on first use.

Until now a store existed only when `mcp.outputLimits.strategy` was set to
`"externalize"`, so a caller that just wanted to bank a worker report had
to configure MCP output limits it did not use. This creates one on demand
and registers `retrieve_context` alongside it, so a banked payload is
readable by the model, not only by host code.

Already-configured instances get the store they already had — the MCP
output normalizer and banking deliberately share one store, so an
externalized tool output and a banked report read back the same way.

##### Returns

[`ArtifactStore`](../type-aliases/ArtifactStore.md)

The artifact store backing [bankArtifact](#bankartifact) / [readArtifact](#readartifact)

---

#### setArtifactStore()

> **setArtifactStore**(`store`): `void`

Replace this instance's artifact store.

Everything that writes or reads artifacts follows the swap: banking,
`retrieve_context`, host-side `readArtifact`, and the MCP output
normalizer — which is rebuilt here because it captured the previous store
at construction. Assigning the field alone would miss it, and
externalized tool outputs would keep landing in the old backend while
read-backs looked in the new one.

Call it before the first bank or externalized tool output: artifacts
already in the previous store are not migrated, and their ids stop
resolving through this instance. `artifacts.store` in the constructor
config is the same thing without the ordering concern.

Ownership: a store you hand in — here or via `artifacts.store` — stays
yours to close. NeuroLink closes only the stores it built itself, when
they are replaced here and on `shutdown()`.

##### Parameters

###### store

[`ArtifactStore`](../type-aliases/ArtifactStore.md)

Any [ArtifactStore](../type-aliases/ArtifactStore.md)

##### Returns

`void`

---

#### bankArtifact()

> **bankArtifact**(`payload`, `options`): `Promise`\<[`BankedArtifactRef`](../type-aliases/BankedArtifactRef.md)\>

Bank a payload to a file and get back a pointer to it.

The payload is stored WHOLE. What you put in the conversation is the
returned `preview` (a bounded head slice) and `readBackHint` (the literal
`retrieve_context` call that fetches the rest) — so a 4 MB worker report
costs a few hundred tokens of context and loses nothing, and compaction
can drop the preview without destroying evidence.

##### Parameters

###### payload

`string`

Complete text or JSON. Never truncated.

###### options

[`BankArtifactOptions`](../type-aliases/BankArtifactOptions.md)

`kind` and `label` are required; see [BankArtifactOptions](../type-aliases/BankArtifactOptions.md)

##### Returns

`Promise`\<[`BankedArtifactRef`](../type-aliases/BankedArtifactRef.md)\>

Id, bounded preview, byte size, and the read-back call

##### Example

```typescript
const ref = await neurolink.bankArtifact(fullReport, {
  kind: "worker-report",
  label: "delegate:auth-review",
  sessionId: "review-1421",
});
// Hand the model ref.preview + ref.readBackHint, never fullReport.
```

---

#### readArtifact()

> **readArtifact**(`id`, `page?`): `Promise`\<`string` \| `null`\>

Read a banked payload back from host code — the programmatic twin of the
model's `retrieve_context({ artifactId })` call.

Omit `page` for the complete payload; pass `{ offset, limit }` to walk a
large one in windows. Returns null when the id is unknown or expired.

##### Parameters

###### id

`string`

`artifactId` from a [BankedArtifactRef](../type-aliases/BankedArtifactRef.md)

###### page?

[`ArtifactPageRequest`](../type-aliases/ArtifactPageRequest.md)

Optional character window

##### Returns

`Promise`\<`string` \| `null`\>

---

#### registerBackgroundCommandTools()

> **registerBackgroundCommandTools**(`policy`): `void`

Register the background-command toolset — `run_command_bg`,
`command_status`, `command_output`, `command_kill` — on this instance, and
declare what may be executed. Opt-in and idempotent: existing callers see
no new tools until they ask for them.

A reviewing agent needs to run real commands — a build, a test suite, a
linter whose output is the evidence for a finding — without blocking its
own loop and without losing a byte of what they printed. These tools start
a command detached, write both streams to files as they arrive, and bank
the COMPLETE files as artifacts when the command settles; the conversation
gets a bounded tail plus the read-back call.

The policy is not optional. `allowedExecutables` is matched exactly
against `argv[0]`, `cwdRoot` is a realpath-checked sandbox, there is never
a shell, and a command that outlives `defaultTimeoutMs` is killed.

##### Parameters

###### policy

[`BackgroundCommandPolicy`](../type-aliases/BackgroundCommandPolicy.md)

What may run, where, for how long, and how loudly

##### Returns

`void`

##### See

- [startBackgroundCommand](#startbackgroundcommand) for the host-side start
- [registerGitTools](#registergittools) for read-only git without a general policy

---

#### setBackgroundCommandPolicy()

> **setBackgroundCommandPolicy**(`policy`): `void`

Declare (or replace) what this instance may execute, without registering
the model-facing tools. Host code that only drives
[startBackgroundCommand](#startbackgroundcommand) itself needs nothing more than this.

##### Parameters

###### policy

[`BackgroundCommandPolicy`](../type-aliases/BackgroundCommandPolicy.md)

What may run, where, for how long, and how loudly

##### Returns

`void`

---

#### startBackgroundCommand()

> **startBackgroundCommand**(`argv`, `options`): `Promise`\<[`BackgroundCommandHandle`](../type-aliases/BackgroundCommandHandle.md)\>

Start a command in the background and get its task id immediately.

##### Parameters

###### argv

`string`[]

Executable first, one entry per argument. Never a command string.

###### options

[`BackgroundCommandOptions`](../type-aliases/BackgroundCommandOptions.md)

cwd (sandboxed), timeout, byte cap, env, label, session

##### Returns

`Promise`\<[`BackgroundCommandHandle`](../type-aliases/BackgroundCommandHandle.md)\>

The task id, the argv that ran, and when it started

##### Example

```typescript
const { taskId } = await neurolink.startBackgroundCommand(
  ["pnpm", "run", "lint"],
  { cwd: repoRoot },
);
// …keep working…
const status = await neurolink.awaitBackgroundCommand(taskId);
const full = await neurolink.readArtifact(status.stdout!.artifactId);
```

##### Throws

when no policy is set, argv is malformed, the executable is not
allowlisted, the policy vetoes it, or the cwd escapes the sandbox

---

#### getBackgroundCommandStatus()

> **getBackgroundCommandStatus**(`taskId`): [`BackgroundCommandStatus`](../type-aliases/BackgroundCommandStatus.md)

Everything known about one command right now — synchronous, so a
mid-loop monitor costs nothing.

##### Parameters

###### taskId

`string`

Task id from [startBackgroundCommand](#startbackgroundcommand)

##### Returns

[`BackgroundCommandStatus`](../type-aliases/BackgroundCommandStatus.md)

##### Throws

when the task id is unknown to this instance

---

#### awaitBackgroundCommand()

> **awaitBackgroundCommand**(`taskId`, `opts?`): `Promise`\<[`BackgroundCommandStatus`](../type-aliases/BackgroundCommandStatus.md)\>

Wait for a command to settle. `timeoutMs` bounds the WAIT, not the
command: when it elapses the current status is returned rather than
thrown, so a caller can poll in bounded steps and never lose the job.

##### Parameters

###### taskId

`string`

Task id from [startBackgroundCommand](#startbackgroundcommand)

###### opts?

`timeoutMs` to bound the wait

###### timeoutMs?

`number`

##### Returns

`Promise`\<[`BackgroundCommandStatus`](../type-aliases/BackgroundCommandStatus.md)\>

---

#### killBackgroundCommand()

> **killBackgroundCommand**(`taskId`, `signal?`): `Promise`\<[`BackgroundCommandStatus`](../type-aliases/BackgroundCommandStatus.md)\>

Kill a running command — SIGTERM, then SIGKILL five seconds later — and
resolve with its settled status. Whatever it printed first is still
banked: killing a command discards the process, never its output.

##### Parameters

###### taskId

`string`

Task id from [startBackgroundCommand](#startbackgroundcommand)

###### signal?

`Signals`

Signal to send first. Default SIGTERM

##### Returns

`Promise`\<[`BackgroundCommandStatus`](../type-aliases/BackgroundCommandStatus.md)\>

---

#### readBackgroundCommandOutput()

> **readBackgroundCommandOutput**(`taskId`, `page`): `Promise`\<[`BackgroundCommandOutputPage`](../type-aliases/BackgroundCommandOutputPage.md)\>

Read one character window of a command's output straight from its log
file — while it is still running, or long after it finished. Offsets,
`totalSize` and `hasMore` match `retrieve_context` exactly.

##### Parameters

###### taskId

`string`

Task id from [startBackgroundCommand](#startbackgroundcommand)

###### page

[`BackgroundCommandPageRequest`](../type-aliases/BackgroundCommandPageRequest.md)

Which stream, and which window of it

##### Returns

`Promise`\<[`BackgroundCommandOutputPage`](../type-aliases/BackgroundCommandOutputPage.md)\>

---

#### registerGitTools()

> **registerGitTools**(`options`): `void`

Register the read-only git toolset — `git_log`, `git_show`, `git_diff`,
`git_blame`, `git_merge_base`, `git_ls_files` — on this instance. Opt-in
and idempotent.

These are BOUNDED tools, not a shell: the model supplies values (a ref, a
path, a line range), never flags, and each tool assembles a fixed argv
from them. That is what keeps them read-only — a free-form argument string
would carry `--output=<file>` and `diff.external` straight through.

Registering them widens nothing else: they run under a private
one-executable policy rooted at `repoRoot`, so `run_command_bg` still
cannot execute git, and no general command policy is required.

##### Parameters

###### options

[`GitToolsetOptions`](../type-aliases/GitToolsetOptions.md)

Repository root, plus timeout / byte-cap / preview bounds

##### Returns

`void`

---

#### runGitCommand()

> **runGitCommand**(`args`, `sessionId?`): `Promise`\<[`GitToolResult`](../type-aliases/GitToolResult.md)\>

Run one read-only git command from host code, with the same bounding the
tools get: the complete stdout is banked, the result carries a preview and
the read-back call.

##### Parameters

###### args

`string`[]

Git arguments, e.g. `["log", "--oneline"]`. Assembled by the
caller, which is responsible for every value in them

###### sessionId?

`string`

Session the command belongs to

##### Returns

`Promise`\<[`GitToolResult`](../type-aliases/GitToolResult.md)\>

##### Throws

when [registerGitTools](#registergittools) has not been called

---

#### executeNetwork()

> **executeNetwork**(`network`, `input`, `options?`): `Promise`\<[`NetworkExecutionResult`](../type-aliases/NetworkExecutionResult.md)\>

Execute an agent network with the given input.

##### Parameters

###### network

[`AgentNetwork`](AgentNetwork.md)

The agent network to execute

###### input

[`NetworkExecutionInput`](../type-aliases/NetworkExecutionInput.md)

Execution input (message and context)

###### options?

[`NetworkExecutionOptions`](../type-aliases/NetworkExecutionOptions.md)

Optional execution options

##### Returns

`Promise`\<[`NetworkExecutionResult`](../type-aliases/NetworkExecutionResult.md)\>

Network execution result with content, trace, and usage

##### See

- [NetworkExecutionInput](../type-aliases/NetworkExecutionInput.md) for input options
- [NetworkExecutionResult](../type-aliases/NetworkExecutionResult.md) for result structure

##### Since

8.38.0

---

#### streamNetwork()

> **streamNetwork**(`network`, `input`, `options?`): `AsyncIterable`\<[`NetworkStreamChunk`](../type-aliases/NetworkStreamChunk.md)\>

Stream agent network execution with real-time events.

##### Parameters

###### network

[`AgentNetwork`](AgentNetwork.md)

The agent network to stream

###### input

[`NetworkExecutionInput`](../type-aliases/NetworkExecutionInput.md)

Execution input (message and context)

###### options?

[`NetworkExecutionOptions`](../type-aliases/NetworkExecutionOptions.md)

Optional execution options

##### Returns

`AsyncIterable`\<[`NetworkStreamChunk`](../type-aliases/NetworkStreamChunk.md)\>

Async iterable of network stream chunks

##### See

[NetworkStreamChunk](../type-aliases/NetworkStreamChunk.md) for chunk types

##### Since

8.38.0

---

#### createOrchestrator()

> **createOrchestrator**(`config?`): `Promise`\<[`NetworkOrchestrator`](NetworkOrchestrator.md)\>

Create a NetworkOrchestrator for managing multiple agent networks.

##### Parameters

###### config?

[`OrchestratorConfig`](../type-aliases/OrchestratorConfig.md)

Orchestrator configuration options

##### Returns

`Promise`\<[`NetworkOrchestrator`](NetworkOrchestrator.md)\>

A new NetworkOrchestrator instance

##### Since

8.38.0

---

#### createCoordinator()

> **createCoordinator**(`config?`): `Promise`\<[`AgentCoordinator`](AgentCoordinator.md)\>

Create an AgentCoordinator for managing agent coordination strategies.

##### Parameters

###### config?

[`CoordinatorConfig`](../type-aliases/CoordinatorConfig.md)

Coordinator configuration options

##### Returns

`Promise`\<[`AgentCoordinator`](AgentCoordinator.md)\>

A new AgentCoordinator instance

##### Since

8.38.0

---

#### createMessageBus()

> **createMessageBus**(`config?`): `Promise`\<[`MessageBus`](MessageBus.md)\>

Create a MessageBus for inter-agent communication.

##### Parameters

###### config?

[`MessageBusConfig`](../type-aliases/MessageBusConfig.md)

Message bus configuration options

##### Returns

`Promise`\<[`MessageBus`](MessageBus.md)\>

A new MessageBus instance

##### Since

8.38.0

---

#### dispose()

> **dispose**(): `Promise`\<`void`\>

Dispose of all resources and cleanup connections
Call this method when done using the NeuroLink instance to prevent resource leaks
Especially important in test environments where multiple instances are created

##### Returns

`Promise`\<`void`\>

---

#### getToolRegistry()

> **getToolRegistry**(): [`MCPToolRegistry`](MCPToolRegistry.md)

Get the tool registry instance
Used internally by server adapters for tool management

##### Returns

[`MCPToolRegistry`](MCPToolRegistry.md)

The MCPToolRegistry instance

---

#### compactSession()

> **compactSession**(`sessionId`, `config?`): `Promise`\<[`CompactionResult`](../type-aliases/CompactionResult.md) \| `null`\>

Manually trigger context compaction for a session.
Runs the full 4-stage compaction pipeline.

##### Parameters

###### sessionId

`string`

###### config?

[`CompactionConfig`](../type-aliases/CompactionConfig.md)

##### Returns

`Promise`\<[`CompactionResult`](../type-aliases/CompactionResult.md) \| `null`\>

---

#### getContextStats()

> **getContextStats**(`sessionId`, `provider?`, `model?`): `Promise`\<\{ `estimatedInputTokens`: `number`; `availableInputTokens`: `number`; `usageRatio`: `number`; `shouldCompact`: `boolean`; `messageCount`: `number`; \} \| `null`\>

Get context usage statistics for a session.
Returns token counts, usage ratio, and breakdown by category.

##### Parameters

###### sessionId

`string`

###### provider?

`string`

###### model?

`string`

##### Returns

`Promise`\<\{ `estimatedInputTokens`: `number`; `availableInputTokens`: `number`; `usageRatio`: `number`; `shouldCompact`: `boolean`; `messageCount`: `number`; \} \| `null`\>

---

#### needsCompaction()

> **needsCompaction**(`sessionId`, `provider?`, `model?`): `boolean`

Check if a session needs compaction.

##### Parameters

###### sessionId

`string`

###### provider?

`string`

###### model?

`string`

##### Returns

`boolean`

---

#### setAuthProvider()

> **setAuthProvider**(`config`): `Promise`\<`void`\>

Set the authentication provider for the NeuroLink instance

##### Parameters

###### config

[`NeuroLinkAuthConfig`](../type-aliases/NeuroLinkAuthConfig.md)

Auth provider or configuration to create one

##### Returns

`Promise`\<`void`\>

---

#### getAuthProvider()

> **getAuthProvider**(): [`AuthProvider`](../type-aliases/AuthProvider.md) \| `undefined`

Get the currently configured authentication provider

##### Returns

[`AuthProvider`](../type-aliases/AuthProvider.md) \| `undefined`

---

#### setAuthContext()

> **setAuthContext**(`context`): `Promise`\<`void`\>

Set the current authentication context for request handling.

Delegates to the global AuthContextHolder so that auth state is NOT
stored as an instance field (which would leak between concurrent requests
sharing the same NeuroLink singleton). Prefer `runWithAuthContext()` from
`authContext.ts` for proper request-scoped context via AsyncLocalStorage.

##### Parameters

###### context

[`AuthenticatedContext`](../type-aliases/AuthenticatedContext.md)

The authenticated user context

##### Returns

`Promise`\<`void`\>

---

#### getAuthContext()

> **getAuthContext**(): `Promise`\<[`AuthenticatedContext`](../type-aliases/AuthenticatedContext.md) \| `undefined`\>

Get the current authentication context.

Checks AsyncLocalStorage first, then falls back to the global holder.

##### Returns

`Promise`\<[`AuthenticatedContext`](../type-aliases/AuthenticatedContext.md) \| `undefined`\>

---

#### clearAuthContext()

> **clearAuthContext**(): `Promise`\<`void`\>

Clear the current authentication context

##### Returns

`Promise`\<`void`\>

---

#### getExternalServerManager()

> **getExternalServerManager**(): [`ExternalServerManager`](ExternalServerManager.md)

Get the external server manager instance
Used internally by server adapters for external MCP server management

##### Returns

[`ExternalServerManager`](ExternalServerManager.md)

The ExternalServerManager instance
