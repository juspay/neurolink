---
title: Feature Guides
description: In-depth guides for NeuroLink's latest capabilities and platform features
keywords: features, capabilities, guides, tutorials, how-to, q3 2025, q4 2025, q1 2026, image generation, gemini, http transport, mcp, audio input
---

# Feature Guides

Comprehensive guides for all NeuroLink features organized by category. Each guide includes setup, usage patterns, configuration, and troubleshooting.

---

## Latest Features (Q1 2026)

| Feature                                                                                  | Description                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| ---------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **[`decide` Inference Type](/docs/features/decide-inference-type)**                      | A third inference type alongside `generate`/`stream`: typed, calibrated `boolean`/`choice`/`score` judgments in one parallel pass — no text. ~400ms, ~$0.00002 per decision on TypeSafe; Perplexity adds about 65 ms for each further question, up to 128 (see [its guide](../getting-started/providers/perplexity-decider.md#limits)); Cloudflare Clef takes up to 64 questions and about 2,048 tokens of state (see [its guide](../getting-started/providers/cloudflare-clef.md#limits)). Providers: [TypeSafe Jev](/docs/getting-started/providers/typesafe); [Laya](/docs/getting-started/providers/laya), open-weights and self-hosted; [XOR](/docs/getting-started/providers/xor), Juspay's open-weights model that also reads an image and audio and extracts typed values; [SubQ](/docs/getting-started/providers/subq), a hosted API; [Perplexity](/docs/getting-started/providers/perplexity-decider), a hosted API that also reads images; [Cloudflare Clef](/docs/getting-started/providers/cloudflare-clef), hosted on Workers AI, which also reads images; [OpenAI Decisions](/docs/getting-started/providers/openai-decisions), OpenAI's Decisions API (public beta), which also reads images; and [ScaleDown](/docs/getting-started/providers/scaledown), a hosted API that reads text only. Fail-open: a no-op when no decision provider is configured (the credentials of Perplexity, Cloudflare Clef and OpenAI Decisions are shared with their text providers; ScaleDown's is its own). |
| **[Model Routing with a Decision Model](/docs/features/classifier-router-jev-strategy)** | One round trip answers difficulty, capabilities, risk, context scope **and** the model pick, with asymmetric confidence bars (0.3 up / 0.6 down).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| **[Model Catalogue](/docs/features/classifier-router-catalog)**                          | Ranks the 64-model registry as an addition to a host-declared pool, never a replacement. One `choice` question ranks all N candidates.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| **[Context Budget](/docs/features/context-budget)**                                      | A per-request compaction threshold derived from how much context the request actually needs. Only ever lowers the default, never raises it.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| **[Relevance Compaction](/docs/features/relevance-compaction)**                          | Stage 0 of the compaction pipeline: asks which earlier messages the current request still needs, plus a quality gate on the generated summary.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| **[Tool Routing with a Decision Model](/docs/features/tool-routing-decision-model)**     | One calibrated yes/no per MCP server, dropping only on a confident "no" — replaces a 15s LLM call at ~400ms on TypeSafe.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| **[RAG Retrieval Planning](/docs/features/rag-retrieval-planning)**                      | Per-query `topK` breadth and whether to use hybrid / graph / rerank. Opt-in via `RAGPipeline`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| **[Real-time Voice Services](/docs/features/real-time-services)**                        | Bidirectional realtime voice APIs — OpenAI Realtime and Gemini Live. Full-duplex audio streaming with tool calls, barge-in, and interruption.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| **[LiveKit Voice Agent](livekit-voice-agent.md)**                                        | WebRTC voice agent using LiveKit for the real-time loop (transport, VAD, turn-taking, worker-per-call scaling) with NeuroLink as the brain (LLM, tools, memory). Cloud or self-hosted.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| **[Provider Fallback & Model Chains](/docs/features/provider-fallback)**                 | `providerFallback` callback + `modelChain` config (v9.58.0) — centralized multi-provider fallback policy for resilient AI workflows.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| **[Credential Validation](/docs/features/credential-validation)**                        | Pre-flight `sdk.checkCredentials()` API + typed `ModelAccessDeniedError` (v9.59.0) — actionable credential errors and validation before first call.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| **[AutoResearch](autoresearch.md)**                                                      | Autonomous AI experiment engine: proposes code changes, runs experiments, evaluates metrics, keeps improvements — runs unattended for hours.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| **[MCP Enhancements](mcp-enhancements.md)**                                              | Advanced MCP features: ToolRouter, ToolCache, RequestBatcher, tool annotations, elicitation protocol, and custom MCP server creation.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| **[Web Toolkit](web-toolkit.md)**                                                        | Opt-in `webFetch`, `webMap`, `webCrawl` and `webExtract` tools from `createWebTools()`: SSRF-guarded fetching, robots.txt, main-content markdown, and pluggable fetcher backends (built-in, Firecrawl, Crawl4AI, Jina).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| **[PPT Generation](ppt-generation.md)**                                                  | Generate professional PowerPoint presentations from text prompts with 35 slide types, 5 themes, and optional AI images.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| **[Video Generation](video-generation.md)**                                              | Generate videos from text prompts using RunwayML (ML5, ML6 Turbo models).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| **[Image Generation with Gemini](../image-generation-streaming.md)**                     | Native image generation using Gemini 2.0 Flash Experimental with imagen-3.0-generate-002 model.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| **[HTTP/Streamable HTTP Transport for MCP](../mcp-http-transport.md)**                   | Connect to remote MCP servers via HTTP with authentication, rate limiting, retry support, and session management.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| **[Audio Input](audio-input.md)**                                                        | Real-time voice conversations with Gemini Live and audio streaming capabilities.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| **[Server Adapters](../guides/server-adapters/index.md)**                                | Expose NeuroLink AI agents as HTTP APIs with Hono, Express, Fastify, and Koa. Production-ready with auth, rate limiting, and streaming.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| **[RAG Document Processing](rag.md)**                                                    | Comprehensive document chunking (10 strategies), hybrid search (BM25 + vector), and reranking (5 types) for retrieval-augmented generation.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| **[Context Compaction](context-compaction.md)**                                          | 5-stage context compaction pipeline with automatic budget management, per-provider token estimation, and non-destructive message tagging.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| **[Memory](memory.md)**                                                                  | Per-user condensed memory that persists across conversations. LLM-powered condensation with S3, Redis, or SQLite storage backends.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| **[Claude Subscription Support](claude-subscription.md)**                                | Multiple authentication methods for Claude (API key, OAuth) with support for Free, Pro, Max, and API tiers.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| **[Client SDK](client-sdk.md)**                                                          | Type-safe HTTP, SSE, and WebSocket clients with React hooks and Vercel AI SDK adapter.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| **[Proxy Accounts Endpoint](proxy-accounts-endpoint.md)**                                | GET /accounts: one row per account joining status, quota, and per-account token totals and API-equivalent cost.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| **[Claude Proxy](claude-proxy.md)**                                                      | Multi-account Claude proxy with OAuth pooling, rate-limit failover, token refresh, and launchd daemon for crash recovery.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| **[Proxy Peer Sharing](/docs/features/proxy-peer-sharing)**                              | Lend unused pool capacity to a peer's proxy with reserve floors, window slices, NeuroCoins, and instant pause or revoke.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| **[Claude Proxy Observability](/docs/features/claude-proxy-observability)**              | How to set up the local OpenObserve stack for the Claude proxy and read the dashboard for traffic health, failures, account routing, cache behavior, and trace drilldown.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| **[Authentication Providers](/docs/features/authentication-providers)**                  | Secure AI endpoints with 11 auth providers (Auth0, Clerk, Firebase, Supabase, Cognito, Keycloak, WorkOS, Better Auth, OAuth2, JWT, Custom) with RBAC, session management, and rate limiting.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |

**Q1 2026 Highlights:**

- **AutoResearch**: Autonomous AI experiment engine inspired by Karpathy's autoresearch. Phase-gated tool access (9 phases), git-backed safety with automatic revert, deterministic metric evaluation via regex, TaskManager integration for continuous unattended research, 12 research tools, 10 typed events, and 9 CLI subcommands
- **Authentication Providers**: Pluggable multi-provider authentication system with 11 providers, per-call token validation in generate/stream, composable middleware (auth + RBAC + rate limiting), in-memory and Redis session storage, AsyncLocalStorage context propagation, and CLI management commands
- **MCP Enhancements**: Advanced MCP features including intelligent tool routing (round-robin, least-loaded, capability-based), result caching with LRU/FIFO/LFU eviction, request batching, tool annotations with safety levels, elicitation protocol for interactive input, MCPServerBase for custom servers, and multi-server management with load balancing
- **PPT Generation**: Create AI-powered PowerPoint presentations with 35 slide types (title, content, charts, timelines, dashboards, composite layouts), 5 built-in themes, optional AI-generated images, and multi-provider support (Vertex, OpenAI, Anthropic, Google AI, Azure, Bedrock)
- **Video Generation**: Create AI-generated videos with RunwayML integration supporting ML5 and ML6 Turbo models, customizable duration (5-10s), and watermark control
- **Gemini Image Generation**: Native support for Google's imagen-3.0-generate-002 model through Gemini 2.0 Flash Experimental for high-quality image synthesis
- **Remote MCP Servers**: HTTP/Streamable HTTP transport enables connecting to cloud-hosted MCP servers with Bearer token authentication, configurable rate limits, automatic retry with exponential backoff, and session management via `Mcp-Session-Id` header
- **Audio Input**: Real-time voice conversations with Gemini Live API enabling bidirectional audio streaming for interactive voice-based AI experiences
- **Server Adapters**: Deploy NeuroLink as production HTTP APIs with support for Hono (recommended), Express, Fastify, and Koa frameworks. Includes built-in authentication, rate limiting, caching, validation middleware, and SSE streaming support.
- **RAG Document Processing**: Full-featured retrieval-augmented generation with 10 chunking strategies (character, recursive, sentence, token, markdown, html, json, latex, semantic, semantic-markdown), hybrid search combining BM25 and vector similarity, 5 reranking types (simple, LLM, batch, cross-encoder, Cohere), and a pluggable vector-store interface (in-memory store built in; bring your own adapter to connect external stores such as Pinecone, Weaviate, or Chroma).
- **Claude Subscription Support**: Flexible authentication supporting API keys and OAuth for Claude Pro/Max subscribers, with model availability tracking and quota management

---

## Core Features (shipped 2025)

| Feature                                                  | Description                                                                                           |
| -------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| **[Image Generation](../image-generation-streaming.md)** | Generate images from text prompts using Gemini models via Vertex AI or Google AI Studio.              |
| **[Enterprise HITL](enterprise-hitl.md)**                | HITL design guide. Event-based tool approval works today; the rest is planned.                        |
| **[Interactive CLI](interactive-cli.md)**                | AI development environment with loop mode, session variables, and conversation memory.                |
| **[MCP Tools Showcase](mcp-tools-showcase.md)**          | Complete guide to 6 built-in tools and connecting external MCP servers across 6 categories.           |
| **[Human-in-the-Loop (HITL)](hitl.md)**                  | Pause AI tool execution for user approval before risky operations like file deletion or API calls.    |
| **[Guardrails Middleware](guardrails.md)**               | Content filtering, PII detection, and safety checks for AI outputs with zero configuration.           |
| **[Redis Conversation Export](conversation-history.md)** | Export complete session history as JSON for analytics, debugging, and compliance auditing.            |
| **[Context Compaction](context-compaction.md)**          | Automatic conversation compression for long-running sessions to stay within token limits.             |
| **[LiteLLM Integration](../litellm-integration.md)**     | Access 100+ AI models across a broad range of AI providers through unified LiteLLM routing interface. |
| **[SageMaker Integration](../sagemaker-integration.md)** | Deploy and use custom-trained models on AWS SageMaker infrastructure with full control.               |

---

## Earlier Core Features (shipped Q3 2025)

| Feature                                                       | Description                                                                                             |
| ------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| **[Multimodal Chat Experiences](multimodal-chat.md)**         | Stream text and images together with automatic provider fallbacks and format conversion.                |
| **[CSV File Support](csv-support.md)**                        | Process CSV files for data analysis with automatic format conversion. Works across supported providers. |
| **[PDF File Support](pdf-support.md)**                        | Process PDF documents for visual analysis and content extraction. Native provider support.              |
| **[Office Documents](office-documents.md)**                   | Process DOCX, PPTX, XLSX files for document analysis. Native Bedrock, Vertex, Anthropic support.        |
| **[Auto Evaluation Engine](auto-evaluation.md)**              | Automated quality scoring and metrics export for AI response validation using LLM-as-judge.             |
| **[CLI Loop Sessions](cli-loop-sessions.md)**                 | Persistent interactive mode with conversation memory and session state for prompt engineering.          |
| **[Regional Streaming Controls](regional-streaming.md)**      | Region-specific model deployment and routing for compliance and latency optimization.                   |
| **[Provider Orchestration Brain](provider-orchestration.md)** | Adaptive provider and model selection with intelligent fallbacks based on task classification.          |

---

## Platform Capabilities at a Glance

| Category                 | Features                                                                                                           | Documentation                                                                                                                            |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------- |
| **Provider unification** | Provider integrations with automatic failover, cost-aware routing, `providerFallback` policy, `modelChain` config  | [Provider Setup](../getting-started/provider-setup.md)                                                                                   |
| **Multimodal pipeline**  | Stream images + CSV data + PDF documents + Office files across providers with auto-detection for mixed file types. | [Multimodal Guide](multimodal-chat.md), [CSV Support](csv-support.md), [PDF Support](pdf-support.md), [Office Docs](office-documents.md) |
| **Voice pipeline**       | TTS (6 providers) + STT (4 providers) + realtime APIs (OpenAI Realtime, Gemini Live)                               | [TTS Guide](tts.md), [STT Guide](audio-input.md), [Realtime Services](/docs/features/real-time-services)                                 |
| **Quality & governance** | Auto-evaluation engine (14 scorers), guardrails middleware, HITL workflows, audit logging                          | [Auto Evaluation](auto-evaluation.md), [Guardrails](guardrails.md), [HITL](hitl.md)                                                      |
| **Memory & context**     | Per-user condensed memory (S3/Redis/SQLite), Redis session export, 5-stage context compaction                      | [Conversation Memory](../conversation-memory.md), [Memory](memory.md), [Redis Export](conversation-history.md)                           |
| **CLI tooling**          | Loop sessions, setup wizard, config validation, Redis auto-detect, JSON output, TTS/STT flags                      | [CLI Loop](cli-loop-sessions.md), [CLI Commands](../cli/commands.md)                                                                     |
| **Enterprise ops**       | Claude proxy, OTLP observability, OpenObserve dashboard, regional routing, credential management                   | [Enterprise Proxy](../enterprise-proxy-setup.md), [Observability](observability.md)                                                      |
| **Tool ecosystem**       | MCP auto discovery, LiteLLM hub access, SageMaker custom deployment, web search                                    | [MCP Integration](../advanced/mcp-integration.md), [MCP Catalog](../guides/mcp/server-catalog.md)                                        |

---

## AI Provider Integration

NeuroLink supports **many AI providers** with unified API access:

| Provider              | Key Features                             | Free Tier    | Tool Support | Status     | Documentation                                                                                               |
| --------------------- | ---------------------------------------- | ------------ | ------------ | ---------- | ----------------------------------------------------------------------------------------------------------- |
| **OpenAI**            | GPT-4o, GPT-4o-mini, o1 models           | No           | Full         | Production | [Setup Guide](../getting-started/provider-setup.md#openai)                                                  |
| **Anthropic**         | Claude 4.6, 4.5/4.0 Sonnet, Opus, Haiku  | No           | Full         | Production | [Setup Guide](../getting-started/provider-setup.md#anthropic), [Subscription Guide](claude-subscription.md) |
| **Google AI**         | Gemini 3 Flash/Pro, Gemini 2.5 Flash/Pro | Free Tier    | Full         | Production | [Setup Guide](../getting-started/provider-setup.md#google-ai)                                               |
| **AWS Bedrock**       | Claude, Titan, Llama, Nova               | No           | Full         | Production | [Setup Guide](../getting-started/provider-setup.md#bedrock)                                                 |
| **Google Vertex**     | Gemini via GCP                           | No           | Full         | Production | [Setup Guide](../getting-started/provider-setup.md#vertex)                                                  |
| **Azure OpenAI**      | GPT-4, GPT-4o, o1                        | No           | Full         | Production | [Setup Guide](../getting-started/provider-setup.md#azure)                                                   |
| **LiteLLM**           | 100+ models unified                      | Varies       | Full         | Production | [Integration Guide](../litellm-integration.md)                                                              |
| **AWS SageMaker**     | Custom deployed models                   | No           | Full         | Production | [Integration Guide](../sagemaker-integration.md)                                                            |
| **Mistral AI**        | Mistral Large, Small                     | Free Tier    | Full         | Production | [Setup Guide](../getting-started/provider-setup.md#mistral)                                                 |
| **Hugging Face**      | 100,000+ models                          | Free         | Partial      | Production | [Setup Guide](../getting-started/provider-setup.md#huggingface)                                             |
| **Ollama**            | Local models                             | Free (Local) | Partial      | Production | [Setup Guide](../getting-started/provider-setup.md#ollama)                                                  |
| **OpenAI Compatible** | Any compatible endpoint                  | Varies       | Full         | Production | [Setup Guide](../getting-started/provider-setup.md#openai-compatible)                                       |
| **OpenRouter**        | 300+ models via unified API              | Free Tier    | Full         | Production | [Setup Guide](../getting-started/provider-setup.md#openrouter)                                              |
| **DeepSeek**          | DeepSeek V3, R1                          | No           | Full         | Production | [Setup Guide](../getting-started/providers/deepseek.md)                                                     |
| **NVIDIA NIM**        | Llama 3.3 70B, 400+ catalog models       | No           | Full         | Production | [Setup Guide](../getting-started/providers/nvidia-nim.md)                                                   |
| **LM Studio**         | Any model loaded in LM Studio (local)    | Free (Local) | Full         | Production | [Setup Guide](../getting-started/providers/lm-studio.md)                                                    |
| **llama.cpp**         | Any GGUF model via llama-server (local)  | Free (Local) | Full         | Production | [Setup Guide](../getting-started/providers/llamacpp.md)                                                     |
| **OpenAI TTS**        | TTS-1, TTS-1-HD, GPT-4o Audio            | No           | N/A          | Production | [Setup Guide](../getting-started/providers/openai-tts.md)                                                   |
| **ElevenLabs**        | Multilingual v2, Turbo v2.5, Flash v2.5  | Free Tier    | N/A          | Production | [Setup Guide](../getting-started/providers/elevenlabs.md)                                                   |
| **Deepgram**          | Nova-3, Nova-2, Enhanced (STT)           | Free Tier    | N/A          | Production | [Setup Guide](../getting-started/providers/deepgram.md)                                                     |
| **Azure Speech**      | Azure Cognitive Services TTS + STT       | No           | N/A          | Production | [Setup Guide](../getting-started/providers/azure-speech.md)                                                 |

**[Provider Comparison Guide](../reference/provider-comparison.md)** - Full feature matrix

---

## Advanced CLI Capabilities

### Interactive Setup Wizard

NeuroLink includes a revolutionary **interactive setup wizard** that guides users through provider configuration in 2-3 minutes:

```bash
# Launch interactive setup wizard
npx @juspay/neurolink setup

# Provider-specific guided setup
npx @juspay/neurolink setup --provider openai
npx @juspay/neurolink setup --provider bedrock
```

**Wizard Features:**

- Secure credential collection with validation
- Real-time authentication testing
- Automatic `.env` file creation
- Recommended model selection
- Quick-start command examples
- Interactive provider discovery

### 15+ CLI Commands

Complete command-line toolkit for every workflow:

| Command          | Description              | Key Features                              |
| ---------------- | ------------------------ | ----------------------------------------- |
| **generate/gen** | Text generation          | Multimodal input, tool support, streaming |
| **stream**       | Real-time streaming      | Live token output, evaluation             |
| **loop**         | Interactive session      | Persistent variables, conversation memory |
| **setup**        | Guided configuration     | Provider wizard, validation               |
| **status**       | Health monitoring        | Provider health, latency checks           |
| **models list**  | Model discovery          | Capability filtering, availability        |
| **config**       | Configuration management | Init, validate, export, reset             |
| **memory**       | Conversation management  | Export, import, stats, clear              |
| **mcp**          | MCP server management    | List, discover, connect, status           |
| **provider**     | Provider operations      | List, test, health dashboard              |
| **ollama**       | Ollama management        | Model download, list, remove              |
| **sagemaker**    | SageMaker operations     | Status, endpoint management               |
| **vertex**       | Vertex AI operations     | Auth status, quota checks                 |
| **completion**   | Shell completion         | Bash and Zsh support                      |
| **validate**     | Config validation        | Environment verification                  |

### Shell Integration

**Bash and Zsh completions** for faster command-line workflows:

```bash
# Install Bash completion
neurolink completion bash >> ~/.bashrc

# Install Zsh completion
neurolink completion zsh >> ~/.zshrc
```

**Learn more:** [Complete CLI Reference](../cli/commands.md)

---

## Built-in Tools & MCP Integration

### 8 Core Built-in Agent Tools

Complete autonomous agent foundation with security and validation:

| Tool                 | Function           | Capabilities                                      | Security   | Status |
| -------------------- | ------------------ | ------------------------------------------------- | ---------- | ------ |
| `getCurrentTime`     | Time access        | Date/time with timezone support                   | Safe       | Active |
| `readFile`           | File reading       | Secure file system access with path validation    | Sandboxed  | Active |
| `writeFile`          | File writing       | File creation and modification with safety checks | HITL       | Active |
| `listFiles`          | Directory listing  | Directory navigation and listing                  | Restricted | Active |
| `createDirectory`    | Directory creation | Directory creation with permission checks         | Validated  | Active |
| `deleteFile`         | File deletion      | File and directory deletion with confirmation     | HITL       | Active |
| `executeCommand`     | Command execution  | System command execution with safety limits       | HITL       | Active |
| `websearchGrounding` | Web search         | Google Vertex web search integration              | API-based  | Active |

**Tool Management System:**

- Dynamic tool registration and validation
- Secure execution with sandboxing
- Result processing and error recovery
- Tool discovery and availability tracking

**[Custom Tools Guide](../sdk/custom-tools.md)** - Create your own tools

---

### Model Context Protocol (MCP) - Enterprise-Grade Ecosystem

#### 5 Built-in MCP Servers

NeuroLink includes **5 production-ready MCP servers** for enterprise agent deployment:

| Server           | Purpose                | Tools Provided                          | Status      |
| ---------------- | ---------------------- | --------------------------------------- | ----------- |
| **AI Core**      | Provider orchestration | generate, select-provider, check-status | Operational |
| **AI Analysis**  | Analytics capabilities | analyze-usage, performance-metrics      | Operational |
| **AI Workflow**  | Workflow automation    | execute-workflow, batch-process         | Operational |
| **Direct Tools** | Agent integration      | file-ops, web-search, execute           | Operational |
| **Utilities**    | General utilities      | time, calculations, formatting          | Operational |

#### Advanced MCP Infrastructure

| Component                   | Capabilities                              | Status |
| --------------------------- | ----------------------------------------- | ------ |
| **Tool Registry**           | Tool registration, execution, statistics  | Active |
| **External Server Manager** | Lifecycle management, health monitoring   | Active |
| **Tool Discovery Service**  | Automatic tool discovery and registration | Active |
| **MCP Factory**             | Lighthouse-compatible server creation     | Active |
| **Flexible Tool Validator** | Universal safety validation               | Active |
| **Context Manager**         | Rich context with 15+ fields              | Active |
| **Tool Orchestrator**       | Sequential pipelines, error handling      | Active |

#### Lighthouse MCP Compatibility

- **Factory Pattern**: `createMCPServer()` fully compatible with Lighthouse architecture
- **Transport Mechanisms**: stdio, HTTP/Streamable HTTP, SSE, WebSocket support (99% compatibility)
- **Tool Standards**: Full MCP specification compliance
- **Context Passing**: Rich context with sessionId, userId, permissions (15+ fields)

#### External MCP Servers

Supported for extended functionality:

**Categories:**

- **Development**: GitHub, GitLab, filesystem access
- **Databases**: PostgreSQL, MySQL, SQLite
- **Cloud Storage**: Google Drive, AWS S3
- **Communication**: Slack, email
- **And many more...**

**Quick Example:**

```typescript
// Add any MCP server dynamically
await neurolink.addExternalMCPServer("github", {
  command: "npx",
  args: ["-y", "@modelcontextprotocol/server-github"],
  transport: "stdio",
  env: { GITHUB_TOKEN: process.env.GITHUB_TOKEN },
});

// Tools automatically available to AI
const result = await neurolink.generate({
  input: { text: 'Create a GitHub issue titled "Bug in auth flow"' },
});
```

**[MCP Integration Guide](../advanced/mcp-integration.md)** - Setup and usage
**[MCP Server Catalog](../guides/mcp/server-catalog.md)** - Directory of 58+ community servers you can connect

---

## Developer Experience Features

### SDK Features

| Feature                     | Description                    | Documentation                                       |
| --------------------------- | ------------------------------ | --------------------------------------------------- |
| **Auto Provider Selection** | Intelligent provider fallback  | [SDK Guide](../sdk/index.md#auto-selection)         |
| **Streaming Responses**     | Real-time token streaming      | [Streaming Guide](../advanced/streaming.md)         |
| **Conversation Memory**     | Automatic context management   | [Memory Guide](../sdk/index.md#memory)              |
| **Full Type Safety**        | Complete TypeScript types      | [Type Reference](../sdk/api-reference.md)           |
| **Error Handling**          | Graceful provider fallback     | [Error Guide](../reference/troubleshooting.md)      |
| **Analytics & Evaluation**  | Usage tracking, quality scores | [Analytics Guide](../advanced/analytics.md)         |
| **Middleware System**       | Request/response hooks         | [Middleware Guide](../custom-middleware-guide.md)   |
| **Framework Integration**   | Next.js, SvelteKit, Express    | [Framework Guides](../sdk/framework-integration.md) |

---

### CLI Features

| Feature                 | Description                       | Documentation                                   |
| ----------------------- | --------------------------------- | ----------------------------------------------- |
| **Interactive Setup**   | Guided provider configuration     | [Setup Guide](../cli/index.md)                  |
| **Text Generation**     | CLI-based generation              | [Generate Command](../cli/commands.md#generate) |
| **Streaming**           | Real-time streaming output        | [Stream Command](../cli/commands.md#stream)     |
| **Loop Sessions**       | Persistent interactive mode       | [Loop Sessions](cli-loop-sessions.md)           |
| **Provider Management** | Health checks and status          | [CLI Guide](../cli/commands.md)                 |
| **Model Evaluation**    | Automated testing                 | [Eval Command](../cli/commands.md#eval)         |
| **MCP Management**      | Server discovery and installation | [MCP CLI](../cli/commands.md)                   |

**15+ Commands** for every workflow - see [Complete CLI Reference](../cli/commands.md)

---

## Smart Model Selection & Cost Optimization

### Cost Optimization Features

- **Automatic Cost Optimization**: Selects cheapest models for simple tasks
- **LiteLLM Model Routing**: Access 100+ models with automatic load balancing
- **Capability-Based Selection**: Find models with specific features (vision, function calling)
- **Intelligent Fallback**: Seamless switching when providers fail

**CLI Examples:**

```bash
# Cost optimization - automatically use cheapest model
npx @juspay/neurolink generate "Hello" --optimize-cost

# LiteLLM specific model selection
npx @juspay/neurolink generate "Complex analysis" --provider litellm --model "anthropic/claude-3-5-sonnet"

# Auto-select best available provider
npx @juspay/neurolink generate "Write code" # Automatically chooses optimal provider
```

**Learn more:** [Provider Orchestration Guide](provider-orchestration.md) · [Classifier Router](/docs/features/classifier-router) — classify each request and route it to a cheaper or more capable model (and tool set) from a pool you define.

---

## Interactive Loop Mode

NeuroLink features a powerful **interactive loop mode** that transforms the CLI into a persistent, stateful session.

### Key Capabilities

- Run any CLI command without restarting session
- Persistent session variables: `set provider openai`, `set temperature 0.9`
- Conversation memory: AI remembers previous turns within session
- Redis auto-detection: Automatically connects if `REDIS_URL` is set
- Export session history as JSON for analytics

### Quick Start

```bash
# Start loop with Redis-backed conversation memory
npx @juspay/neurolink loop --enable-conversation-memory --auto-redis

# Start loop without Redis auto-detection
npx @juspay/neurolink loop --enable-conversation-memory --no-auto-redis
```

### Example Session

```bash
# Start the interactive session
$ npx @juspay/neurolink loop

neurolink » set provider google-ai
✓ provider set to google-ai

neurolink » set temperature 0.8
✓ temperature set to 0.8

neurolink » generate "Tell me a fun fact about space"
The quietest place on Earth is an anechoic chamber at Microsoft's headquarters...

# Exit the session
neurolink » exit
```

**[Complete Loop Guide](cli-loop-sessions.md)** - Full documentation with all commands

---

## Enterprise & Production Features

### Production Capabilities

| Feature                      | Description                         | Use Case                     | Documentation                                                     |
| ---------------------------- | ----------------------------------- | ---------------------------- | ----------------------------------------------------------------- |
| **Enterprise Proxy**         | Corporate proxy support             | Behind firewalls             | [Proxy Setup](../enterprise-proxy-setup.md)                       |
| **Redis Memory**             | Distributed conversation state      | Multi-instance deployment    | [Redis Guide](../getting-started/provider-setup.md#redis)         |
| **Cost Optimization**        | Automatic cheapest model selection  | Budget control               | [Cost Guide](../guides/enterprise/cost-optimization.md)           |
| **Multi-Provider Failover**  | Automatic provider switching        | High availability            | [Failover Guide](../guides/enterprise/multi-provider-failover.md) |
| **Telemetry & Monitoring**   | OpenTelemetry integration           | Observability                | [Observability Guide](observability.md)                           |
| **Security Hardening**       | Credential management, auditing     | Compliance                   | [Security Guide](../guides/enterprise/compliance.md)              |
| **Custom Model Hosting**     | SageMaker integration               | Private models               | [SageMaker Guide](../sagemaker-integration.md)                    |
| **Load Balancing**           | LiteLLM proxy integration           | Scale & routing              | [Load Balancing Guide](../guides/enterprise/load-balancing.md)    |
| **Audit Trails**             | Comprehensive logging               | Compliance                   | [Audit Guide](../guides/enterprise/audit-trails.md)               |
| **Configuration Management** | Environment & credential management | Multi-environment deployment | [Config Guide](../configuration-management.md)                    |

### Advanced Security Features

#### Human-in-the-Loop (HITL)

Event-based approval for sensitive tool calls. The shipped configuration is `HITLConfig`:

```typescript
const neurolink = new NeuroLink({
  hitl: {
    enabled: true,
    dangerousActions: ["delete", "remove", "drop"], // Required; substring match on the tool name
    timeout: 30000, // Rejects if nobody answers (default)
    autoApproveOnTimeout: false,
    autoApproveExclusions: [], // Exact tool names never auto-approved on timeout
    auditLogging: true, // Logs each request and decision
    customRules: [], // { name, condition(toolName, args), requiresConfirmation, customMessage? }
  },
});
```

**What ships today:**

- Pause a tool call until your app answers over the SDK event emitter
- Reject on timeout, or auto-approve with exclusions
- `customRules` for conditional approval
- A log entry for each request and decision (a log, not a compliance control)

**Planned, not implemented:** an allow-list or deny-list policy, bulk approval, confidence thresholds, escalation and asynchronous review. See the [Enterprise HITL guide](enterprise-hitl.md) for the target design and [#752](https://github.com/juspay/neurolink/issues/752).

#### Advanced Proxy Support

Corporate network compatibility:

| Proxy Type           | Support | Features                                 |
| -------------------- | ------- | ---------------------------------------- |
| **AWS Proxy**        | Full    | AWS-specific proxy configuration         |
| **HTTP/HTTPS Proxy** | Full    | Proxy support across supported providers |
| **No-Proxy Bypass**  | Full    | Bypass configuration and utilities       |

#### Enhanced Guardrails

AI-powered content security:

- **Content Filtering**: Automatic content screening
- **Toxicity Detection**: Toxic content filtering
- **PII Redaction**: Privacy protection and PII detection
- **Custom Rules**: Configurable policy rules
- **Security Reporting**: Detailed security event reporting

### Security & Compliance

- Deployable within SOC 2 Type II environments — NeuroLink itself is not audited or certified
- Deployable on ISO 27001-certified infrastructure — that certification is your infrastructure's, not NeuroLink's
- GDPR-conscious data handling (EU-region providers selectable; you own compliance)
- Deployable in HIPAA-aligned configurations — you are responsible for a compliant setup
- Hardened OS verified (SELinux, AppArmor)
- Zero credential logging
- Encrypted configuration storage

**[Enterprise Deployment Guide](../guides/enterprise/multi-provider-failover.md)** - Complete production patterns

---

## Middleware & Extension System

### Advanced Middleware Architecture

Pluggable request/response processing for custom workflows:

#### Built-in Middleware

| Middleware          | Purpose                     | Features                                            | Status |
| ------------------- | --------------------------- | --------------------------------------------------- | ------ |
| **Analytics**       | Usage tracking & monitoring | Token counting, timing, performance metrics         | Active |
| **Guardrails**      | Content security            | Content policies, toxicity detection, PII filtering | Active |
| **Auto Evaluation** | Quality scoring             | LLM-as-judge, accuracy metrics, safety validation   | Active |

#### Middleware System Capabilities

```typescript
// Middleware Configuration
type MiddlewareFactoryOptions = {
  middleware?: NeuroLinkMiddleware[]; // Custom middleware registration
  enabledMiddleware?: string[]; // Selective activation
  disabledMiddleware?: string[]; // Selective deactivation
  middlewareConfig?: Record<string, MiddlewareConfig>; // Per-middleware configuration
  preset?: string; // Preset configurations
  global?: {
    // Global settings
    maxExecutionTime?: number;
    continueOnError?: boolean;
  };
};
```

**Middleware Features:**

- Dynamic middleware registration
- Pipeline execution with performance tracking
- Runtime configuration changes
- Error handling and graceful recovery
- Priority-based execution order
- Detailed execution statistics

**[Custom Middleware Guide](../custom-middleware-guide.md)** - Build your own middleware

---

## Performance & Optimization

### Intelligent Cost Optimization

- **Model Resolver**: Cost optimization algorithms and intelligent routing
- **Performance Routing**: Speed-optimized provider selection
- **Concurrent Initialization**: Reduced latency through parallel loading
- **Caching Strategies**: Intelligent response and configuration caching

### Advanced SageMaker Features

Beyond basic integration - enterprise-grade custom model deployment:

| Feature                      | Description                                          | Status      |
| ---------------------------- | ---------------------------------------------------- | ----------- |
| **Adaptive Semaphore**       | Dynamic concurrency control for optimal throughput   | Implemented |
| **Structured Output Parser** | Complex response parsing and validation              | Implemented |
| **Capability Detection**     | Automatic endpoint capability discovery              | Implemented |
| **Batch Inference**          | Efficient batch processing for high-volume workloads | Implemented |
| **Diagnostics System**       | Real-time endpoint monitoring and debugging          | Implemented |

### Error Handling & Resilience

Production-grade fault tolerance:

- **MCP Circuit Breaker**: Fault tolerance with state management
- **Error Hierarchies**: Comprehensive error types for HITL, providers, and MCP
- **Graceful Degradation**: Intelligent fallback strategies
- **Retry Logic**: Configurable retry with exponential backoff

**[Performance Optimization Guide](../performance-optimization.md)** - Complete optimization strategies

---

## Advanced Integrations

| Integration                                                    | Description                                                                                         |
| -------------------------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| **[LiteLLM Integration](../litellm-integration.md)**           | Access 100+ models across a broad range of AI providers via LiteLLM routing with unified interface. |
| **[SageMaker Integration](../sagemaker-integration.md)**       | Deploy and call custom endpoints directly from NeuroLink CLI/SDK with full control.                 |
| **[Memory](memory.md)**                                        | Per-user condensed memory with S3/Redis/SQLite storage and LLM-powered condensation.                |
| **[Enterprise Proxy](../enterprise-proxy-setup.md)**           | Configure outbound policies and compliance posture for corporate environments.                      |
| **[Configuration Management](../configuration-management.md)** | Manage environments, regions, and credentials safely across deployments.                            |

---

## Advanced Features

| Feature                                                                                   | Description                                                                        |
| ----------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| :material-factory: **[Factory Pattern Architecture](../factory-pattern-architecture.md)** | Unified provider interface with automatic fallbacks and type-safe implementations. |
| :material-database-cog: **[Conversation Memory](../conversation-memory.md)**              | Deep dive into memory management and Redis integration.                            |
| :material-middleware: **[Custom Middleware](../custom-middleware-guide.md)**              | Build request/response hooks for logging, filtering, and custom processing.        |
| :material-speedometer: **[Performance Optimization](../performance-optimization.md)**     | Caching, connection pooling, and latency optimization strategies.                  |
| :material-chart-timeline: **[Telemetry & Observability](observability.md)**               | OpenTelemetry integration for distributed tracing and monitoring.                  |
| :material-test-tube: **[Testing Guide](../testing.md)**                                   | Provider-agnostic testing, mocking, and quality assurance strategies.              |
| :material-chart-box: **[Analytics & Evaluation](../advanced/analytics.md)**               | Usage tracking, cost monitoring, and quality scoring for AI responses.             |
| :material-flash: **[Streaming](../advanced/streaming.md)**                                | Real-time token streaming with provider-specific optimizations.                    |
| :material-head-cog: **[Thinking Configuration](thinking-configuration.md)**               | Configure extended thinking levels for supported models (Anthropic, Gemini 2.5+).  |
| :material-code-json: **[Structured Output](structured-output.md)**                        | JSON schema-based structured output with provider-specific formatting.             |
| :material-text-to-speech: **[Text-to-Speech (TTS)](tts.md)**                              | Basic TTS support via Google Cloud TTS (Neural2, Wavenet, Standard voices).        |

---

## See Also

- **[Getting Started](../getting-started/index.md)** - Quick start and installation
- **[CLI Reference](../cli/commands.md)** - Command-line interface documentation
- **[SDK Reference](../sdk/api-reference.md)** - TypeScript API documentation
- **[Enterprise Guides](../guides/enterprise/multi-provider-failover.md)** - Production deployment patterns
- **[Tutorials](../tutorials/index.md)** - Step-by-step implementation guides
- **[Examples](../examples/index.md)** - Real-world code samples
