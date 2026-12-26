/**
 * TypeScript server launcher for `http.chat` cases: serves the built
 * `/v1/chat/completions` route with the fake provider as upstream and prints
 * `PARITY_LISTENING <url>`. Configuration comes from the environment:
 * PARITY_UPSTREAM_URL, PARITY_PROVIDER, PARITY_CREDENTIALS_KEY, PARITY_API_KEY.
 */
import { connect, createServer } from "node:net";
import { NeuroLink } from "../../dist/index.js";
import {
  createOpenAIProxyRoutes,
  HonoServerAdapter,
} from "../../dist/server/index.js";

const provider = process.env.PARITY_PROVIDER ?? "";
const neurolink = new NeuroLink({
  credentials: {
    [process.env.PARITY_CREDENTIALS_KEY ?? provider]: {
      apiKey: process.env.PARITY_API_KEY,
      baseURL: `${process.env.PARITY_UPSTREAM_URL}/v1`,
    },
  },
});

const port = await new Promise<number>((resolve, reject) => {
  const probe = createServer().once("error", reject);
  probe.listen(0, "127.0.0.1", () => {
    const address = probe.address();
    probe.close(() =>
      address && typeof address !== "string"
        ? resolve(address.port)
        : reject(new Error("no free port")),
    );
  });
});

const server = new HonoServerAdapter(neurolink, { port, host: "127.0.0.1" });
server.registerRouteGroup(
  createOpenAIProxyRoutes(
    {
      resolve: (model: string) => ({ provider, model }),
      getFallbackChain: () => [],
      isClaudeTarget: () => false,
    },
    "",
  ),
);
await server.initialize();
await server.start();
// start() resolves before the socket accepts, so wait until it does.
while (
  !(await new Promise<boolean>((resolve) => {
    const socket = connect(port, "127.0.0.1", () => {
      socket.destroy();
      resolve(true);
    });
    socket.once("error", () => resolve(false));
  }))
) {
  await new Promise((resolve) => setTimeout(resolve, 25));
}
process.stdout.write(`\nPARITY_LISTENING http://127.0.0.1:${port}\n`);
