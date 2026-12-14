[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / MCPEnhancementsConfig

# Type Alias: MCPEnhancementsConfig

> **MCPEnhancementsConfig** = `object`

Configuration for MCP enhancement modules wired into generate()/stream() paths.

These modules are automatically applied during tool execution when configured:

- cache: Tool result caching (enabled by default, opt out with enabled: false)
- annotations: Auto-infer tool safety metadata (enabled by default)
- router: Multi-server tool routing (auto-activates with 2+ servers)
- batcher: Batch programmatic tool calls (disabled by default)
- discovery: Enhanced tool search and filtering (enabled by default)
- middleware: Global tool execution middleware chain (empty by default)

## Properties

### callMetaProvider?

> `optional` **callMetaProvider?**: [`McpCallMetaProvider`](McpCallMetaProvider.md)

The `_meta` provider of outgoing external MCP calls, installed before the
instance can send one. The same as calling
`neurolink.setMcpCallMetaProvider()` right after construction, without the
window in which a call could go out with no `_meta`.

---

### inputRequiredHandler?

> `optional` **inputRequiredHandler?**: [`McpInputRequiredHandler`](McpInputRequiredHandler.md)

The handler of an external MCP call whose result is `input_required`,
installed at construction. See `neurolink.setMcpInputRequiredHandler()`.

---

### configPath?

> `optional` **configPath?**: `string`

Explicit path of a project MCP configuration (`.mcp-config.json` shape)
to load when MCP initialises. Relative paths resolve against the
working directory. This is the SDK's only way to load a project file:
the working directory is never searched implicitly, because a directory
is not a trust boundary — a cloned repository's `.mcp-config.json`
would otherwise run its servers with your credentials.

---

### trustProjectConfig?

> `optional` **trustProjectConfig?**: `boolean`

Load `<cwd>/.mcp-config.json` without naming it. Set this only when the
working directory is one you control. Default: false.

---

### cache?

> `optional` **cache?**: `object`

Tool result caching. Default: enabled. Set enabled: false to opt out.

#### enabled?

> `optional` **enabled?**: `boolean`

#### ttl?

> `optional` **ttl?**: `number`

Cache TTL in milliseconds. Default: 300000 (5 min)

#### maxSize?

> `optional` **maxSize?**: `number`

Maximum cache entries. Default: 500

#### strategy?

> `optional` **strategy?**: [`CacheStrategy`](CacheStrategy.md)

Eviction strategy. Default: 'lru'

---

### annotations?

> `optional` **annotations?**: `object`

Tool annotation auto-inference. Default: enabled.

#### enabled?

> `optional` **enabled?**: `boolean`

#### autoInfer?

> `optional` **autoInfer?**: `boolean`

Auto-infer annotations from tool name/description. Default: true

---

### router?

> `optional` **router?**: `object`

Tool routing for multi-server environments. Auto-activates when 2+ external servers exist.

#### enabled?

> `optional` **enabled?**: `boolean`

#### strategy?

> `optional` **strategy?**: [`RoutingStrategy`](RoutingStrategy.md)

Routing strategy. Default: 'least-loaded'

#### enableAffinity?

> `optional` **enableAffinity?**: `boolean`

Enable session affinity. Default: false

---

### batcher?

> `optional` **batcher?**: `object`

Request batching for programmatic executeTool() calls. Default: disabled.

#### enabled?

> `optional` **enabled?**: `boolean`

#### maxBatchSize?

> `optional` **maxBatchSize?**: `number`

Max requests per batch. Default: 10

#### maxWaitMs?

> `optional` **maxWaitMs?**: `number`

Max wait before flushing batch in ms. Default: 100

---

### discovery?

> `optional` **discovery?**: `object`

Enhanced tool discovery. Default: enabled.

#### enabled?

> `optional` **enabled?**: `boolean`

---

### middleware?

> `optional` **middleware?**: [`ToolMiddleware`](ToolMiddleware.md)[]

Global tool middleware applied to every tool execution. Default: empty.

---

### outputLimits?

> `optional` **outputLimits?**: `object`

Large MCP tool output handling.

MCP servers can return arbitrarily large payloads. Without limits these
are loaded entirely into memory, cached in full, stored whole in Redis, and
injected into the LLM context window — all of which silently fail at scale.

When configured, NeuroLink intercepts oversized outputs at the tool boundary
(before caching and before memory persistence) and applies the chosen
strategy so the model receives a compact surrogate instead of a firehose.

Two strategies:

- "inline" Keep sending the full payload to the model regardless of
  size. A warning is emitted above warnBytes.
- "externalize" Store the full payload on disk as an artifact and return a
  compact surrogate with a head/tail preview and an artifact
  ID. The model uses `retrieve_context` with that ID to read
  the full output on demand, with offset/limit pagination.

Defaults (when `outputLimits` is set):
strategy = "externalize"
maxBytes = 100 KB (100 _ 1024)
warnBytes = 50 KB (50 _ 1024)

#### strategy?

> `optional` **strategy?**: `"inline"` \| `"externalize"`

What to do when output exceeds maxBytes. Default: "externalize".

#### maxBytes?

> `optional` **maxBytes?**: `number`

Byte ceiling above which the strategy fires. Default: 102400 (100 KB).

#### warnBytes?

> `optional` **warnBytes?**: `number`

Bytes at which a warning is emitted even when still inline. Default: 51200 (50 KB).
