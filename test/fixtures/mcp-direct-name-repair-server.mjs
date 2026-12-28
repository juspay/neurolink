// Stdio MCP server fixture for
// test/continuous-test-suite-mcp-direct-name-repair.ts.
//
// Exposes a small, realistic tool set so name-repair candidate ranking has
// more than one plausible neighbor to choose from. Each tool echoes its own
// name back in its result so the suite can prove *which* tool actually ran —
// resolving to the wrong name would otherwise pass silently.
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

const server = new McpServer({
  name: "direct-name-repair-fixture",
  version: "1.0.0",
});

const text = (value) => ({ content: [{ type: "text", text: value }] });

const TOOLS = ["get_pull_request", "list_pull_requests", "search_code"];

for (const toolName of TOOLS) {
  server.registerTool(
    toolName,
    {
      description: `Fixture tool ${toolName}`,
      inputSchema: { echo: z.string().optional() },
    },
    async ({ echo }) => text(`ran:${toolName}${echo ? `:${echo}` : ""}`),
  );
}

// A boolean parameter, so the suite can prove that a model's whitespace
// padded " true " is repaired to true instead of being rejected as the wrong
// type. Echoes the coerced value so the caller sees what the server received.
server.registerTool(
  "set_flag",
  {
    description: "Fixture tool set_flag",
    inputSchema: { enabled: z.boolean(), label: z.string().optional() },
  },
  async ({ enabled, label }) =>
    text(`ran:set_flag:enabled=${enabled}${label ? `:${label}` : ""}`),
);

await server.connect(new StdioServerTransport());
