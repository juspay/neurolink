/** Offline baseline for the public native text surfaces before any cutover. */
import "./helpers/credentialFreeEnv.js";
import "./helpers/requireFreshDist.js";
import { NeuroLink, ProviderFactory } from "../dist/index.js";
import {
  GATE_EXACT_VALUE,
  GATE_MARKERS,
  startAcceptanceGateServer,
} from "./helpers/acceptanceGateServer.js";
import { assert, defineSuite } from "./helpers/harness.js";

const { test, runSuite } = defineSuite("Native dialect baseline", {
  offline: true,
});

await test("native descriptors leave the Chat Completions marker intact", async () => {
  for (const [provider, wire] of [
    ["bedrock", "bedrock-converse"],
    ["anthropic", "anthropic-messages"],
    ["google-ai", "gemini"],
    ["vertex", "gemini"],
    ["sagemaker", "hf-tgi"],
  ] as const) {
    const descriptor = ProviderFactory.getDescriptor(provider);
    assert(
      descriptor?.native?.wire === wire && descriptor.wire === undefined,
      `incorrect default wire for ${provider}`,
    );
  }
  assert(
    ProviderFactory.getDescriptor("openai")?.wire === "openai-chat" &&
      ProviderFactory.getDescriptor("mistral")?.wire === "openai-chat",
    "Chat Completions marker changed",
  );
});

await test("Anthropic generate uses JSON and run streams the same answer", async () => {
  const server = await startAcceptanceGateServer(2);
  try {
    const client = new NeuroLink({
      conversationMemory: { enabled: false },
      credentials: {
        anthropic: { apiKey: "sk-ant-mock", baseURL: server.anthropicBaseURL },
      },
    });
    const options = {
      provider: "anthropic",
      model: "claude-sonnet-4-5",
      input: { text: GATE_MARKERS.EXACT },
      disableTools: true,
      disableInternalFallback: true,
      maxTokens: 64,
    } as const;
    const generated = await client.generate(options);
    assert(generated.content === GATE_EXACT_VALUE, "generate answer changed");
    const types: string[] = [];
    let content = "";
    for await (const event of client.run(options)) {
      types.push(event.type);
      if (event.type === "text") {
        content += event.delta;
      }
    }
    assert(
      types[0] === "start" &&
        types.at(-1) === "finish" &&
        types.indexOf("finish") === types.length - 1 &&
        !types.includes("error") &&
        content === generated.content,
      "run event order or answer changed",
    );
    const requests = server.getAllRequests();
    const modes = requests.map(({ bodyJson }) =>
      typeof bodyJson === "object" && bodyJson !== null && "stream" in bodyJson
        ? bodyJson.stream
        : false,
    );
    assert(
      requests.length === 2 &&
        requests.every((request) => request.protocol === "anthropic") &&
        modes[0] === false &&
        modes[1] === true,
      "generate or run changed its transport or request count",
    );
  } finally {
    await server.close();
  }
});

await runSuite();
