// The TypeScript side: the OpenAI route from the built package, hosted by the
// package's own server adapter. Reads PARITY_PROVIDER and PARITY_PORT.
import { NeuroLink } from "../../../dist/index.js";
import {
  createOpenAIProxyRoutes,
  createServer,
} from "../../../dist/server/index.js";

const provider = process.env.PARITY_PROVIDER;
const port = Number(process.env.PARITY_PORT);
const server = await createServer(new NeuroLink(), {
  config: {
    port,
    host: "127.0.0.1",
    basePath: "",
    // The adapter's own limits would hide what the route does.
    timeout: 900_000,
    rateLimit: { enabled: false },
    logging: { enabled: false },
  },
});
server.registerRouteGroup(
  createOpenAIProxyRoutes(
    {
      resolve: (model) => ({ provider, model }),
      getFallbackChain: () => [],
    },
    "",
  ),
);
await server.initialize();
await server.start();
console.log(`listening on http://127.0.0.1:${port}`);
