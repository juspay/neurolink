/**
 * Child-process scenario for test 6.7 in continuous-test-suite-context.ts.
 *
 * A NeuroLink stream that produces no output must leave the span it stamps at
 * Langfuse level WARNING with the enriched "Stream produced no output ..."
 * status message (src/lib/utils/noOutputSentinel.ts stampNoOutputSpan), and no
 * later writer may overwrite that message.
 *
 * It runs in its own process because the tracer provider has to be registered
 * before NeuroLink is imported: the context suite imports NeuroLink statically,
 * and a provider registered after that import never sees NeuroLink's spans.
 *
 * Prints one JSON line on stdout: every finished span that carries a
 * `no_output` or Langfuse level attribute, plus whether the sentinel chunk
 * reached the caller. The server is local: it sends the 200 OK headers and an
 * SSE comment, then kills the connection, so no provider is contacted.
 */
import http from "node:http";
import { trace } from "@opentelemetry/api";
import {
  InMemorySpanExporter,
  SimpleSpanProcessor,
} from "@opentelemetry/sdk-trace-base";
import { NodeTracerProvider } from "@opentelemetry/sdk-trace-node";

const exporter = new InMemorySpanExporter();
const provider = new NodeTracerProvider({
  spanProcessors: [new SimpleSpanProcessor(exporter)],
});
trace.disable();
provider.register();

const { NeuroLink } = await import("../../dist/index.js");

const server = http.createServer((req, res) => {
  if (req.url === "/v1/models") {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ data: [{ id: "test-model" }] }));
    return;
  }
  // writeHead() only stores the headers, so they are flushed with an SSE
  // comment (no model content) before the connection is killed: the client
  // sees the 200 and an open event stream, then a dropped connection.
  res.writeHead(200, { "Content-Type": "text/event-stream" });
  res.write(": connected\n\n", () => res.destroy());
});
await new Promise<void>((resolve, reject) => {
  server.once("error", reject);
  server.listen(0, "127.0.0.1", () => resolve());
});
const address = server.address();
const port = typeof address === "object" && address ? address.port : 0;

const sdk = new NeuroLink();
let sentinelSeen = false;
try {
  const result = await sdk.stream({
    provider: "openai-compatible",
    model: "test-model",
    input: { text: "hi" },
    maxTokens: 10,
    disableTools: true,
    disableInternalFallback: true,
    credentials: {
      openaiCompatible: {
        baseURL: `http://127.0.0.1:${port}/v1`,
        apiKey: "test-key",
      },
    },
  } as never);
  for await (const chunk of result.stream) {
    const meta = (chunk as { metadata?: Record<string, unknown> }).metadata;
    if (meta?.noOutput === true) {
      sentinelSeen = true;
    }
  }
} catch {
  // The connection kill also surfaces as a stream error after the sentinel;
  // the spans, not the throw, are what this scenario reports.
}
await sdk.shutdown?.()?.catch(() => {});
await new Promise<void>((resolve) => server.close(() => resolve()));
await provider.forceFlush();

const spans = exporter
  .getFinishedSpans()
  .filter(
    (span) =>
      span.attributes.no_output !== undefined ||
      span.attributes["langfuse.observation.level"] !== undefined,
  )
  .map((span) => ({
    name: span.name,
    noOutput: span.attributes.no_output ?? null,
    level: span.attributes["langfuse.observation.level"] ?? null,
    statusMessage:
      span.attributes["langfuse.observation.status_message"] ?? null,
  }));
console.log(JSON.stringify({ sentinelSeen, spans }));
process.exit(0);
