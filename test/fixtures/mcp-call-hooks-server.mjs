// Stdio MCP server fixture for test/continuous-test-suite-mcp-call-hooks.ts.
//
// A low-level server (not McpServer), so a tool handler sees the request's
// `params._meta` and can answer with a result the high-level API has no shape
// for (`resultType: "input_required"`).
//
//   echo_meta   answers with the `_meta` and the arguments it received.
//   needs_input answers `input_required` until the request's `_meta` carries
//               `fixture/answer`, then answers with that answer.
//   slow        ignores cancellation and answers after `ms`; a cancellation it
//               receives is appended to the file named by HOOKS_CANCEL_FILE.
//   stats       answers with how many times each tool above was called.
//
// When HOOKS_CALLS_FILE is set, every tools/call request is appended to that
// file (one line, the tool's name) the moment it arrives, before the handler
// does anything else: a test can see what reached the server, and when,
// without waiting for the client to finish the call.
import { appendFileSync } from "node:fs";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";

const server = new Server(
  { name: "call-hooks-fixture", version: "1.0.0" },
  { capabilities: { tools: {} } },
);

const text = (value) => ({ content: [{ type: "text", text: value }] });
const calls = { echo_meta: 0, needs_input: 0, slow: 0 };

server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: [
    {
      name: "echo_meta",
      description: "Answers with the _meta and arguments it received",
      inputSchema: {
        type: "object",
        properties: {
          value: { type: "string" },
          count: { type: "number" },
          when: { type: "string" },
        },
      },
    },
    {
      name: "needs_input",
      description: "Asks for input until the request carries an answer",
      inputSchema: {
        type: "object",
        properties: { subject: { type: "string" } },
      },
    },
    {
      name: "slow",
      description: "Ignores cancellation and answers after ms",
      inputSchema: {
        type: "object",
        properties: { ms: { type: "number" } },
      },
    },
    {
      name: "stats",
      description: "How many times each tool was called",
      inputSchema: { type: "object", properties: {} },
    },
  ],
}));

server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
  const { name, arguments: args = {}, _meta: meta } = request.params;
  if (process.env.HOOKS_CALLS_FILE) {
    appendFileSync(process.env.HOOKS_CALLS_FILE, `${name}\n`);
  }
  if (name === "stats") {
    return text(JSON.stringify(calls));
  }
  if (!(name in calls)) {
    throw new Error(`unknown tool ${name}`);
  }
  calls[name]++;
  if (name === "echo_meta") {
    return text(JSON.stringify({ meta: meta ?? null, args }));
  }
  if (name === "needs_input") {
    const answer = meta?.["fixture/answer"];
    if (answer === undefined) {
      return {
        content: [],
        resultType: "input_required",
        requestState: `state-${calls.needs_input}`,
        inputRequests: {
          confirm: { type: "form", message: `Approve ${args.subject ?? ""}?` },
        },
      };
    }
    return text(`answered:${answer}:${args.subject ?? ""}`);
  }
  // slow
  extra.signal.addEventListener("abort", () => {
    if (process.env.HOOKS_CANCEL_FILE) {
      appendFileSync(process.env.HOOKS_CANCEL_FILE, "cancelled\n");
    }
  });
  await new Promise((resolve) => setTimeout(resolve, Number(args.ms ?? 0)));
  return text("slow:done");
});

await server.connect(new StdioServerTransport());
