<script lang="ts">
  import { reveal } from "$lib/actions/reveal";

  const faqs = [
    {
      question: "What is NeuroLink?",
      answer:
        "NeuroLink is an open-source TypeScript AI SDK that provides unified access to AI providers (OpenAI, Anthropic, Google, AWS Bedrock, Azure, Mistral, DeepSeek, NVIDIA NIM, LM Studio, llama.cpp, and more) through a single consistent API. It includes RAG processing, MCP integration, multi-agent workflows, voice (TTS/STT/realtime), and handles 50+ file types — all in one npm package.",
    },
    {
      question: "Is NeuroLink free to use?",
      answer:
        "Yes. NeuroLink is fully open source under the MIT license and free to use in both personal and commercial projects. There are no usage fees, no vendor lock-in, and no premium tiers. You only pay for the AI provider API calls (OpenAI, Anthropic, etc.) you make through it.",
    },
    {
      question: "How does NeuroLink compare to LangChain or Vercel AI SDK?",
      answer:
        "NeuroLink is a single TypeScript package that includes providers, RAG (10 chunking strategies, an in-memory vector store with a pluggable interface for external stores), MCP integration that connects any MCP server, multi-agent workflows, voice processing, and observability. LangChain requires multiple packages (LangChain + LangGraph + LangSmith) and is Python-first. Vercel AI SDK focuses on provider abstraction but lacks native RAG, agents, voice, and workflow support.",
    },
    {
      question: "What AI providers does NeuroLink support?",
      answer:
        "NeuroLink supports providers including OpenAI, Anthropic Claude, Google AI Studio (Gemini), Google Vertex AI, AWS Bedrock, Azure OpenAI, Mistral, LiteLLM (100+ models via proxy), Ollama (local models), Hugging Face, AWS SageMaker, OpenRouter, DeepSeek (V3/R1), NVIDIA NIM (400+ catalog models), LM Studio (local), llama.cpp (local GGUF), and any OpenAI-compatible endpoint. Voice: OpenAI TTS, ElevenLabs, Google TTS, Azure TTS, Whisper, Deepgram, Azure STT, Google STT. Switch providers with a single config change — no code modifications needed.",
    },
    {
      question: "Where did NeuroLink come from?",
      answer:
        "NeuroLink was extracted from production systems at Juspay, a fintech company. The SDK represents 500K+ lines of TypeScript across 1,200+ source files, with 300+ end-to-end test suites.",
    },
    {
      question: "What is MCP and how does NeuroLink use it?",
      answer:
        "MCP (Model Context Protocol) is an open standard for connecting AI models to external tools and data sources. With NeuroLink you can connect any MCP server from code or a .mcp-config.json file, over 4 transport types (stdio, HTTP, SSE, WebSocket). It also includes unique MCP enhancements like ToolRouter, ToolCache, and RequestBatcher that no competitor offers.",
    },
    {
      question: "Can I use NeuroLink with local/self-hosted models?",
      answer:
        "Yes. NeuroLink supports Ollama for local model inference — run Llama, Mistral, CodeLlama, and other open-source models entirely on your machine with zero API costs. It also supports LiteLLM proxy (100+ models), vLLM, LocalAI, and any OpenAI-compatible endpoint for self-hosted deployments.",
    },
    {
      question: "Does NeuroLink support RAG (Retrieval-Augmented Generation)?",
      answer:
        "Yes. NeuroLink includes a complete RAG workflow with 10 chunking strategies (character, recursive, sentence, token, markdown, HTML, JSON, LaTeX, semantic, semantic-markdown), an in-memory vector store plus a pluggable interface for external stores, hybrid search combining BM25 lexical search with vector similarity, and 5 reranker types. Pass files directly to generate() and NeuroLink handles chunking, embedding, and retrieval automatically.",
    },
    {
      question: "What file types can NeuroLink process?",
      answer:
        "NeuroLink supports 50+ file types as multimodal inputs: images (JPEG, PNG, GIF, WebP, HEIC), documents (PDF, DOCX, XLSX, PPTX, RTF, ODT), data files (CSV, JSON, YAML, XML), markup (HTML, SVG, Markdown), source code (50+ languages including TypeScript, Python, Go, Rust, Java), media (MP4, MP3, WAV, AVI), and archives (ZIP, TAR, GZ). All processed automatically through the ProcessorRegistry.",
    },
    {
      question: "How does NeuroLink handle streaming?",
      answer:
        "NeuroLink supports 4 streaming patterns with 24 event types: real-time text streaming, tool call streaming, structured output streaming, and image generation streaming. All patterns include backpressure control, error recovery, and work consistently across supported providers through a unified stream() API.",
    },
    {
      question: "Can NeuroLink build multi-agent systems?",
      answer:
        "Yes. NeuroLink supports 3 agent topologies: hub-spoke (coordinator delegates to specialists), mesh (peer-to-peer collaboration), and sequential flow (sequential processing). The AgentNetwork orchestrator manages agent lifecycle, message routing, and shared context. Agents can use MCP tools, RAG, and memory independently.",
    },
    {
      question: "What observability and monitoring does NeuroLink provide?",
      answer:
        "NeuroLink integrates with Langfuse for LLM-specific observability (token tracking, cost analysis, trace visualization) and OpenTelemetry for distributed tracing. It includes 14 evaluation scorers, external TracerProvider support for existing OTEL setups, and context management via setLangfuseContext() for userId, sessionId, and custom metadata.",
    },
    {
      question: "Does NeuroLink have a CLI?",
      answer:
        "Yes. The NeuroLink CLI mirrors the full SDK API. Core commands include: neurolink generate (text generation), neurolink stream (streaming), neurolink loop (interactive REPL session with persistent memory), neurolink setup (provider configuration), neurolink status (health checks), and neurolink mcp list (MCP tool discovery). Install via npm install -g @juspay/neurolink or use npx for ad-hoc usage.",
    },
    {
      question: "How does NeuroLink handle context window limits?",
      answer:
        "NeuroLink includes a 4-stage context compaction workflow that runs automatically: (1) tool output pruning — replaces old tool results with placeholders, (2) file read deduplication — keeps only the latest read of each file, (3) LLM summarization — structured 9-section summaries with iterative merging, and (4) sliding window truncation. The BudgetChecker triggers auto-compaction when context usage exceeds 80%.",
    },
    {
      question: "Is NeuroLink production-ready?",
      answer:
        "NeuroLink was extracted from production systems at Juspay and includes Redis-backed conversation memory, provider failover with automatic retry, middleware for guardrails and content filtering, Human-in-the-Loop (HITL) approval workflows for dangerous operations, and comprehensive error handling with typed errors via ErrorFactory. Evaluate it against your own reliability requirements before deploying.",
    },
  ];

  let openIndex = $state(-1);

  function toggle(i: number) {
    openIndex = openIndex === i ? -1 : i;
  }
</script>

<div class="section-ecosystem">
  <section
    data-topology-phase="ecosystem"
    class="max-w-[800px] mx-auto px-4 md:px-6 py-24 md:py-32 relative z-10"
  >
    <div use:reveal={{ y: 40 }} class="text-center mb-10 md:mb-16">
      <p class="eyebrow text-[var(--color-nl-accent-lighter)] mb-4">FAQ</p>
      <h2 class="section-headline font-display text-white drop-shadow-lg">
        Frequently asked questions
      </h2>
    </div>

    <div class="space-y-3 sm:space-y-4" use:reveal={{ y: 30, stagger: 0.06 }}>
      {#each faqs as faq, i}
        <div class="glass-panel overflow-hidden transition-all duration-300">
          <button
            onclick={() => toggle(i)}
            class="w-full flex items-center justify-between px-4 py-4 sm:px-6 sm:py-5 text-left hover:bg-[rgba(255,255,255,0.02)] transition-colors duration-150"
            aria-expanded={openIndex === i}
          >
            <span
              class="text-[14px] sm:text-[15px] font-medium text-white pr-4 leading-relaxed"
            >
              {faq.question}
            </span>
            <svg
              xmlns="http://www.w3.org/2000/svg"
              width="18"
              height="18"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              stroke-width="2.5"
              stroke-linecap="round"
              stroke-linejoin="round"
              class="shrink-0 text-[var(--color-nl-sky)] transition-transform duration-300 drop-shadow-[0_0_8px_rgba(0,240,255,0.4)]"
              class:rotate-180={openIndex === i}
            >
              <path d="m6 9 6 6 6-6" />
            </svg>
          </button>

          {#if openIndex === i}
            <div
              class="px-4 pb-4 pt-2 sm:px-6 sm:pb-6 border-t border-[rgba(255,255,255,0.05)] bg-[rgba(0,0,0,0.2)]"
            >
              <p
                class="text-[13.5px] sm:text-[14.5px] text-[var(--color-text-body)] leading-relaxed mt-4"
              >
                {faq.answer}
              </p>
            </div>
          {/if}
        </div>
      {/each}
    </div>
  </section>
</div>
