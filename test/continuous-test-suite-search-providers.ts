#!/usr/bin/env tsx
import "dotenv/config";

/**
 * Search providers, offline half: drives `createSearchTools`,
 * `createSearchProvider` and `SearchProviderRegistry` from `dist/index.js`
 * against a loopback server answering in each vendor's response shape, and
 * asserts what went on the wire. Declared `offline`: the loopback is the only
 * upstream, so a provider-shaped failure is a real FAIL.
 * Run: pnpm run build && pnpm exec tsx test/continuous-test-suite-search-providers.ts
 */

import { execFile } from "node:child_process";
import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import {
  NeuroLink,
  createSearchTools,
  createSearchProvider,
  SearchProviderRegistry,
  SearchProviderError,
  SEARCH_PROVIDER_NAMES,
} from "../dist/index.js";
import { defineSuite, assert, assertEqual } from "./helpers/harness.js";
import { assertDistFresh } from "./helpers/distFreshness.js";

assertDistFresh();

const { test, runSuite, section } = defineSuite("Search Providers", {
  offline: true,
  perTestTimeoutMs: 30_000,
});

// The stand-in is the only upstream: an inherited proxy must not sit in
// front of it, for this process or the children it starts.
const PROXY_ENV = [
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "ALL_PROXY",
  "SOCKS_PROXY",
  "http_proxy",
  "https_proxy",
  "all_proxy",
  "socks_proxy",
];
const LOOPBACK_NO_PROXY = "127.0.0.1,localhost,::1";
process.env.NO_PROXY = LOOPBACK_NO_PROXY;
process.env.no_proxy = LOOPBACK_NO_PROXY;

// Mock vendor server

type Recorded = {
  method: string;
  path: string;
  query: Record<string, string>;
  headers: Record<string, string | string[] | undefined>;
  body: Record<string, unknown>;
};
type Reply = {
  status: number;
  body: unknown;
  delayMs?: number;
  headers?: Record<string, string>;
  /** Send the headers and a first chunk, then never finish the body. */
  hang?: boolean;
};
type Override = (req: Recorded, nth: number) => Reply | undefined;

const requests: Recorded[] = [];
let override: Override | undefined;

const FIXTURES: Record<string, unknown> = {
  "/serper/search": {
    organic: [
      {
        title: "Serper One",
        link: "https://one.example/a",
        snippet: "first",
        position: 1,
        date: "2 days ago",
      },
      { title: "No link", snippet: "dropped" },
      {
        title: "Serper Two",
        link: "https://two.example/b",
        snippet: "second",
        position: 2,
      },
    ],
    credits: 1,
  },
  "/serper/news": {
    news: [
      {
        title: "News A",
        link: "https://news.example/a",
        snippet: "headline",
        date: "1 hour ago",
        source: "Example Times",
        imageUrl: "https://img.example/a.jpg",
        position: 1,
      },
    ],
    credits: 1,
  },
  "/serper/images": {
    images: [
      {
        title: "Picture",
        imageUrl: "https://img.example/full.jpg",
        thumbnailUrl: "https://img.example/thumb.jpg",
        source: "Pics",
        domain: "pics.example",
        link: "https://pics.example/page",
        position: 1,
      },
    ],
    credits: 1,
  },
  "/serpapi/search.json?engine=google": {
    search_information: { total_results: 2 },
    organic_results: [
      {
        position: 1,
        title: "SerpApi One",
        link: "https://s1.example/",
        snippet: "s-one",
        source: "S1",
      },
      {
        position: 2,
        title: "SerpApi Two",
        link: "https://s2.example/",
        snippet: "s-two",
      },
    ],
  },
  "/serpapi/search.json?engine=google_news": {
    news_results: [
      {
        position: 1,
        title: "Flat story",
        link: "https://n1.example/",
        source: { name: "Paper One", icon: "https://n1.example/i.png" },
        date: "01/02/2026, 10:30 PM",
        iso_date: "2026-01-02T15:30:13Z",
        thumbnail: "https://n1.example/t.jpg",
      },
      {
        position: 2,
        title: "Cluster",
        stories: [
          {
            position: 1,
            title: "Clustered story",
            link: "https://n2.example/",
            source: { name: "Paper Two" },
            iso_date: "2026-01-03T00:00:00Z",
          },
        ],
      },
      {
        position: 3,
        title: "Lead story",
        link: "https://n3.example/",
        source: { name: "Paper Three" },
        stories: [
          { position: 1, title: "Lead again", link: "https://n3.example/" },
          { position: 2, title: "Follow-up", link: "https://n4.example/" },
        ],
      },
      {
        position: 4,
        highlight: { title: "Highlighted", link: "https://n5.example/" },
        stories: [
          { position: 1, title: "Related", link: "https://n6.example/" },
        ],
      },
    ],
  },
  "/serpapi/search.json?engine=google_images": {
    images_results: [
      {
        position: 1,
        title: "Img",
        link: "https://host.example/page",
        original: "https://host.example/orig.png",
        thumbnail: "https://serpapi.example/thumb.png",
        source: "host.example",
      },
    ],
  },
  "/serpapi/search.json?engine=google_trends": {
    search_metadata: { status: "Success" },
    interest_over_time: { timeline_data: [] },
  },
  "/exa/search": {
    requestId: "r1",
    results: [
      {
        id: "e1",
        title: "Exa One",
        url: "https://exa1.example/x",
        publishedDate: "2026-10-01T00:00:00.000Z",
        author: null,
        image: "https://exa1.example/og.png",
        highlights: ["exa highlight"],
      },
    ],
    costDollars: { total: 0.005 },
  },
  "/exa/findSimilar": {
    requestId: "r2",
    results: [
      {
        id: "e2",
        title: "Similar",
        url: "https://similar.example/",
        text: "similar text body",
      },
    ],
    costDollars: { total: 0.004 },
  },
  "/brave/web/search": {
    type: "search",
    web: {
      results: [
        {
          title: "Brave <strong>One</strong>",
          url: "https://b1.example/",
          description: "brave <strong>desc</strong> &amp; more",
          page_age: "2026-09-01T00:00:00",
          age: "2 months ago",
          profile: { name: "B1 Site" },
          meta_url: { hostname: "b1.example" },
          thumbnail: { src: "https://imgs.brave.example/t.jpg" },
        },
      ],
    },
  },
  "/brave/news/search": {
    type: "news",
    results: [
      {
        title: "Brave News",
        url: "https://bn.example/",
        description: "news desc",
        age: "3 hours ago",
        meta_url: { hostname: "bn.example" },
      },
    ],
  },
  "/tavily/search": {
    query: "q",
    answer: null,
    images: [
      { url: "https://tv.example/i1.jpg", description: "image one" },
      "https://tv.example/i2.jpg",
    ],
    results: [
      {
        title: "Tavily One",
        url: "https://tv1.example/p",
        content: "tavily content",
        score: 0.9,
        published_date: "Tue, 11 Mar 2025 17:00:00 GMT",
      },
    ],
    response_time: 0.5,
    usage: { credits: 1 },
  },
};

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
  });
}

const server = createServer((req, res) => {
  void readBody(req).then(async (raw) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    let body: Record<string, unknown>;
    try {
      body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
    } catch {
      body = {};
    }
    const recorded: Recorded = {
      method: req.method ?? "",
      path: url.pathname,
      query: Object.fromEntries(url.searchParams.entries()),
      headers: req.headers,
      body,
    };
    requests.push(recorded);
    const nth = requests.filter((r) => r.path === recorded.path).length;
    const custom = override?.(recorded, nth);
    const key =
      url.pathname === "/serpapi/search.json"
        ? `${url.pathname}?engine=${url.searchParams.get("engine")}`
        : url.pathname;
    const reply: Reply = custom ?? {
      status: FIXTURES[key] ? 200 : 404,
      body: FIXTURES[key] ?? { error: "not found" },
    };
    if (reply.delayMs) {
      await new Promise((r) => setTimeout(r, reply.delayMs));
    }
    if (res.destroyed) {
      return;
    }
    res.writeHead(reply.status, {
      "content-type": "application/json",
      ...reply.headers,
    });
    if (reply.hang) {
      res.write("{");
      return;
    }
    res.end(
      typeof reply.body === "string" ? reply.body : JSON.stringify(reply.body),
    );
  });
});

await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
const BASE = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

const KEYS = {
  serper: "serper-test-key",
  serpapi: "serpapi-test-key",
  exa: "exa-test-key",
  brave: "brave-test-key",
  tavily: "tavily-test-key",
} as const;

function providerOptions(name: keyof typeof KEYS, extra = {}) {
  return {
    apiKey: KEYS[name],
    baseUrl: `${BASE}/${name}`,
    retryDelayMs: 10,
    ...extra,
  };
}

const allProviders = {
  serper: providerOptions("serper"),
  serpapi: providerOptions("serpapi"),
  exa: providerOptions("exa"),
  brave: providerOptions("brave"),
  tavily: providerOptions("tavily"),
};

// No real vendor keys may leak into this suite: "first configured provider"
// would otherwise pick a real vendor and leave the loopback.
const ENV_KEYS = [
  "SERPER_API_KEY",
  "SERPAPI_API_KEY",
  "EXA_API_KEY",
  "BRAVE_SEARCH_API_KEY",
  "TAVILY_API_KEY",
];
for (const name of ENV_KEYS) {
  delete process.env[name];
}

function reset(): void {
  requests.length = 0;
  override = undefined;
}

function lastRequest(): Recorded {
  const r = requests[requests.length - 1];
  assert(r !== undefined, "mock server received no request");
  return r;
}

async function expectSearchError(
  promise: Promise<unknown>,
  code: string,
  label: string,
): Promise<void> {
  let caught: unknown;
  try {
    await promise;
  } catch (error) {
    caught = error;
  }
  if (caught === undefined) {
    throw new Error(`${label}: expected the call to reject`);
  }
  if (!(caught instanceof SearchProviderError)) {
    throw new Error(`${label}: expected a SearchProviderError`);
  }
  assertEqual(caught.code, code, `${label}: error code`);
}

/** The rejection of a call that must fail with a SearchProviderError. */
async function searchErrorOf(
  promise: Promise<unknown>,
  label: string,
): Promise<InstanceType<typeof SearchProviderError>> {
  let caught: unknown;
  try {
    await promise;
  } catch (error) {
    caught = error;
  }
  if (!(caught instanceof SearchProviderError)) {
    throw new Error(`${label}: expected a SearchProviderError rejection`);
  }
  return caught;
}

/** A loopback port with nothing listening on it. */
async function closedPort(): Promise<number> {
  const probe = createServer();
  await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const { port } = probe.address() as AddressInfo;
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  return port;
}

/** A value that must be present, narrowed for the lines that follow. */
function present<T>(value: T | undefined, label: string): T {
  if (value === undefined) {
    throw new Error(`${label}: missing`);
  }
  return value;
}

const DIST_ENTRY = pathToFileURL(
  fileURLToPath(new URL("../dist/index.js", import.meta.url)),
).href;
const execFileAsync = promisify(execFile);

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- tool results are a union read field-by-field below
type AnyResult = any;

await runSuite(async () => {
  section("registry and exports");

  await test("registry lists the five built-in providers", async () => {
    const available = SearchProviderRegistry.getAvailable();
    for (const name of ["serper", "serpapi", "exa", "brave", "tavily"]) {
      assert(available.includes(name), `registry is missing ${name}`);
    }
    assertEqual([...SEARCH_PROVIDER_NAMES].length, 5, "default order length");
    assert(
      SearchProviderRegistry.get("exa")?.supportsFindSimilar === true,
      "exa must advertise findSimilar",
    );
    assert(
      SearchProviderRegistry.get("serper")?.supportsFindSimilar === false,
      "serper must not advertise findSimilar",
    );
    await expectSearchError(
      createSearchProvider("nope"),
      "UNKNOWN_PROVIDER",
      "unknown provider",
    );
  });

  await test("createSearchTools is opt-in: not in a fresh NeuroLink's tools", async () => {
    const sdk = new NeuroLink({ conversationMemory: { enabled: false } });
    try {
      const tools = await sdk.getAllAvailableTools();
      const names = tools.map((t: { name: string }) => t.name);
      assert(!names.includes("webSearch"), "webSearch present by default");
      assert(!names.includes("findSimilar"), "findSimilar present by default");
    } finally {
      await sdk.shutdown?.().catch(() => {});
    }
  });

  section("serper");

  await test("web: gl/hl/num/page/tbs and X-API-KEY on the wire, results normalized", async () => {
    reset();
    const serper = await createSearchProvider("serper", allProviders.serper);
    const res = await serper.search({
      query: "weather forecast",
      region: "US",
      language: "en",
      num: 10,
      page: 2,
      timeRange: "week",
    });
    const req = lastRequest();
    assertEqual(req.method, "POST", "method");
    assertEqual(req.path, "/serper/search", "path");
    assertEqual(req.headers["x-api-key"], KEYS.serper, "auth header");
    assertEqual(req.body.q, "weather forecast", "q");
    assertEqual(req.body.gl, "us", "gl is lower-cased");
    assertEqual(req.body.hl, "en", "hl");
    assertEqual(req.body.num, 10, "num");
    assertEqual(req.body.page, 2, "page");
    assertEqual(req.body.tbs, "qdr:w", "tbs");
    assertEqual(res.provider, "serper", "provider");
    assertEqual(res.results.length, 2, "result without link is dropped");
    assertEqual(res.results[0].title, "Serper One", "title");
    assertEqual(res.results[0].url, "https://one.example/a", "url");
    assertEqual(res.results[0].snippet, "first", "snippet");
    assertEqual(res.results[0].position, 1, "position");
    assertEqual(res.results[0].publishedAt, "2 days ago", "date");
    assertEqual(res.results[1].position, 2, "second position");
    assertEqual(res.costUnits, 1, "credits");
    assertEqual(res.costUnit, "credits", "cost unit");
    assert(res.raw === undefined, "raw must be opt-in");
  });

  await test("news and images hit their endpoints and map imageUrl/source", async () => {
    reset();
    const serper = await createSearchProvider("serper", allProviders.serper);
    const news = await serper.search({ query: "x", type: "news" });
    assertEqual(lastRequest().path, "/serper/news", "news path");
    assertEqual(news.results[0].source, "Example Times", "news source");
    assertEqual(
      news.results[0].imageUrl,
      "https://img.example/a.jpg",
      "news image",
    );
    const images = await serper.search({
      query: "x",
      type: "images",
      includeRaw: true,
    });
    assertEqual(lastRequest().path, "/serper/images", "images path");
    assertEqual(
      images.results[0].url,
      "https://pics.example/page",
      "image page url",
    );
    assertEqual(
      images.results[0].imageUrl,
      "https://img.example/full.jpg",
      "image url",
    );
    assert(images.raw !== undefined, "includeRaw attaches raw");
  });

  section("serpapi");

  await test("web: engine=google with gl/hl/num/start/tbs and api_key", async () => {
    reset();
    const serpapi = await createSearchProvider("serpapi", allProviders.serpapi);
    const res = await serpapi.search({
      query: "coffee",
      region: "us",
      language: "en",
      num: 10,
      page: 3,
      timeRange: "day",
    });
    const req = lastRequest();
    assertEqual(req.method, "GET", "method");
    assertEqual(req.path, "/serpapi/search.json", "path");
    assertEqual(req.query.engine, "google", "engine");
    assertEqual(req.query.api_key, KEYS.serpapi, "api_key");
    assertEqual(req.query.gl, "us", "gl");
    assertEqual(req.query.hl, "en", "hl");
    assertEqual(req.query.num, "10", "num");
    assertEqual(req.query.start, "20", "start = (page-1)*num");
    assertEqual(req.query.tbs, "qdr:d", "tbs");
    assertEqual(res.results.length, 2, "organic results");
    assertEqual(res.results[0].source, "S1", "source");
    assertEqual(res.costUnit, "searches", "cost unit");
  });

  await test("web: page > 1 needs num ≤ 10, since a short page would leave a gap", async () => {
    reset();
    const serpapi = await createSearchProvider("serpapi", allProviders.serpapi);
    await serpapi.search({ query: "x", num: 20 });
    assertEqual(lastRequest().query.num, "20", "page 1 sends a large num");
    assertEqual(lastRequest().query.start, undefined, "page 1 has no start");
    await serpapi.search({ query: "x", num: 5, page: 2 });
    assertEqual(lastRequest().query.start, "5", "small pages offset by num");
    await serpapi.search({ query: "x", page: 2 });
    assertEqual(lastRequest().query.start, "10", "default page size is 10");
    const before = requests.length;
    await expectSearchError(
      serpapi.search({ query: "x", num: 20, page: 2 }),
      "UNSUPPORTED",
      "web page 2 with num 20",
    );
    assertEqual(requests.length, before, "unsupported call made no request");
  });

  await test("news: google_news, when: operator, story clusters flattened, page>1 rejected", async () => {
    reset();
    const serpapi = await createSearchProvider("serpapi", allProviders.serpapi);
    const res = await serpapi.search({
      query: "elections",
      type: "news",
      region: "us",
      language: "en",
      timeRange: "week",
    });
    const req = lastRequest();
    assertEqual(req.query.engine, "google_news", "engine");
    assertEqual(req.query.q, "elections when:7d", "when operator in q");
    assertEqual(req.query.gl, "us", "gl");
    assertEqual(req.query.hl, "en", "hl");
    assert(req.query.tbs === undefined, "google_news gets no tbs");
    assertEqual(res.query, "elections", "response keeps the caller's query");
    assertEqual(
      res.results.map((r) => new URL(r.url).hostname).join(","),
      "n1.example,n2.example,n3.example,n4.example,n5.example,n6.example",
      "parent, highlight and stories, one result per url",
    );
    assertEqual(res.results[0].source, "Paper One", "source.name");
    assertEqual(
      res.results[0].publishedAt,
      "2026-01-02T15:30:13Z",
      "iso_date preferred",
    );
    assertEqual(
      res.results[0].imageUrl,
      "https://n1.example/t.jpg",
      "thumbnail",
    );
    assertEqual(
      res.results[1].url,
      "https://n2.example/",
      "clustered story url",
    );
    const before = requests.length;
    await expectSearchError(
      serpapi.search({ query: "x", type: "news", page: 2 }),
      "UNSUPPORTED",
      "news page 2",
    );
    assertEqual(requests.length, before, "unsupported call made no request");
  });

  await test("images: google_images with ijn; imageUrl is the original", async () => {
    reset();
    const serpapi = await createSearchProvider("serpapi", allProviders.serpapi);
    const res = await serpapi.search({
      query: "x",
      type: "images",
      page: 2,
      num: 1,
    });
    const req = lastRequest();
    assertEqual(req.query.engine, "google_images", "engine");
    assertEqual(req.query.ijn, "1", "ijn");
    assertEqual(res.results.length, 1, "num applied");
    assertEqual(res.results[0].url, "https://host.example/page", "page url");
    assertEqual(
      res.results[0].imageUrl,
      "https://host.example/orig.png",
      "original",
    );
    await serpapi.search({ query: "x", type: "images", page: 100 });
    assertEqual(lastRequest().query.ijn, "99", "page 100 is the last ijn");
    const before = requests.length;
    await expectSearchError(
      serpapi.search({ query: "x", type: "images", page: 101 }),
      "UNSUPPORTED",
      "images page 101",
    );
    assertEqual(requests.length, before, "unsupported call made no request");
  });

  await test("rawEngine passes any engine and params through unnormalized", async () => {
    reset();
    const serpapi = await createSearchProvider("serpapi", allProviders.serpapi);
    const raw = (await serpapi.rawEngine("google_trends", {
      q: "tea",
      geo: "US",
      data_type: "TIMESERIES",
    })) as Record<string, unknown>;
    const req = lastRequest();
    assertEqual(req.query.engine, "google_trends", "engine");
    assertEqual(req.query.geo, "US", "geo passthrough");
    assertEqual(req.query.data_type, "TIMESERIES", "param passthrough");
    assertEqual(req.query.api_key, KEYS.serpapi, "api_key added");
    assert(
      typeof raw.interest_over_time === "object",
      "raw body returned as-is",
    );
    await expectSearchError(
      serpapi.rawEngine("bad engine!"),
      "INVALID_INPUT",
      "engine name validation",
    );
  });

  await test("an HTTP error never echoes the api_key", async () => {
    reset();
    override = () => ({
      status: 401,
      body: { error: `Invalid API key: ${KEYS.serpapi}` },
    });
    const serpapi = await createSearchProvider("serpapi", allProviders.serpapi);
    let caught: unknown;
    try {
      await serpapi.search({ query: "x" });
    } catch (error) {
      caught = error;
    }
    if (!(caught instanceof SearchProviderError)) {
      throw new Error("expected a SearchProviderError rejection");
    }
    assertEqual(caught.code, "HTTP_ERROR", "code");
    assertEqual(caught.status, 401, "status");
    assert(!caught.message.includes(KEYS.serpapi), "key leaked into message");
    assert(caught.message.includes("[REDACTED]"), "key is redacted");
  });

  await test("a blank explicit key falls back to the environment variable", async () => {
    reset();
    process.env.SERPAPI_API_KEY = KEYS.serpapi;
    try {
      const serpapi = await createSearchProvider("serpapi", {
        ...allProviders.serpapi,
        apiKey: "  ",
      });
      assert(serpapi.isConfigured(), "provider must see the env key");
      await serpapi.search({ query: "x" });
      assertEqual(lastRequest().query.api_key, KEYS.serpapi, "env key sent");
    } finally {
      delete process.env.SERPAPI_API_KEY;
    }
  });

  section("exa");

  await test("search: userLocation/category/startPublishedDate/numResults; cost in usd", async () => {
    reset();
    const exa = await createSearchProvider("exa", allProviders.exa);
    const res = await exa.search({
      query: "battery startups",
      type: "news",
      region: "us",
      num: 5,
      timeRange: "month",
    });
    const req = lastRequest();
    assertEqual(req.path, "/exa/search", "path");
    assertEqual(req.headers["x-api-key"], KEYS.exa, "auth header");
    assertEqual(req.body.userLocation, "US", "userLocation upper-case");
    assertEqual(req.body.category, "news", "category");
    assertEqual(req.body.numResults, 5, "numResults");
    const start = Date.parse(String(req.body.startPublishedDate));
    const days = (Date.now() - start) / 86_400_000;
    assert(days > 30 && days < 32, "startPublishedDate about a month back");
    assertEqual(
      res.results[0].snippet,
      "exa highlight",
      "snippet from highlights",
    );
    assertEqual(res.results[0].source, "exa1.example", "source = hostname");
    assertEqual(
      res.results[0].imageUrl,
      "https://exa1.example/og.png",
      "image",
    );
    assertEqual(res.costUnits, 0.005, "costDollars.total");
    assertEqual(res.costUnit, "usd", "cost unit");
  });

  await test("unsupported combos are errors, not silently ignored", async () => {
    reset();
    const exa = await createSearchProvider("exa", allProviders.exa);
    await expectSearchError(
      exa.search({ query: "x", language: "en" }),
      "UNSUPPORTED",
      "exa language",
    );
    await expectSearchError(
      exa.search({ query: "x", type: "images" }),
      "UNSUPPORTED",
      "exa images",
    );
    await expectSearchError(
      exa.search({ query: "x", page: 2 }),
      "UNSUPPORTED",
      "exa page",
    );
    await expectSearchError(
      exa.search({ query: "x", region: "usa" }),
      "INVALID_INPUT",
      "bad region",
    );
    await expectSearchError(
      exa.search({ query: "  " }),
      "INVALID_INPUT",
      "empty query",
    );
    assertEqual(requests.length, 0, "no request was sent for rejected input");
  });

  await test("findSimilar posts the url and normalizes", async () => {
    reset();
    const exa = await createSearchProvider("exa", allProviders.exa);
    assert(exa.supportsFindSimilar && !!exa.findSimilar, "exa has findSimilar");
    const res = await exa.findSimilar!({
      url: "https://seed.example/",
      num: 3,
    });
    const req = lastRequest();
    assertEqual(req.path, "/exa/findSimilar", "path");
    assertEqual(req.body.url, "https://seed.example/", "url");
    assertEqual(req.body.numResults, 3, "numResults");
    assertEqual(
      res.results[0].snippet,
      "similar text body",
      "snippet from text",
    );
  });

  section("brave");

  await test("web: country/search_lang/count/offset/freshness and token header", async () => {
    reset();
    const brave = await createSearchProvider("brave", allProviders.brave);
    const res = await brave.search({
      query: "coffee",
      region: "us",
      language: "pt",
      num: 15,
      page: 3,
      timeRange: "year",
    });
    const req = lastRequest();
    assertEqual(req.method, "GET", "method");
    assertEqual(req.path, "/brave/web/search", "path");
    assertEqual(req.headers["x-subscription-token"], KEYS.brave, "auth header");
    assertEqual(req.query.country, "US", "country is upper-cased");
    assertEqual(req.query.search_lang, "pt-br", "Brave's spelling of pt");
    assertEqual(req.query.count, "15", "count");
    assertEqual(req.query.offset, "2", "offset = page-1");
    assertEqual(req.query.freshness, "py", "freshness");
    assertEqual(res.results[0].title, "Brave One", "tags stripped from title");
    assertEqual(
      res.results[0].snippet,
      "brave desc & more",
      "tags/entities stripped",
    );
    assertEqual(res.results[0].source, "B1 Site", "profile name");
    assertEqual(
      res.results[0].imageUrl,
      "https://imgs.brave.example/t.jpg",
      "thumbnail",
    );
  });

  await test("news endpoint; images and over-limit num rejected", async () => {
    reset();
    const brave = await createSearchProvider("brave", allProviders.brave);
    const news = await brave.search({ query: "x", type: "news" });
    assertEqual(lastRequest().path, "/brave/news/search", "news path");
    assertEqual(news.results[0].source, "bn.example", "meta_url hostname");
    await expectSearchError(
      brave.search({ query: "x", type: "images" }),
      "UNSUPPORTED",
      "brave images",
    );
    await expectSearchError(
      brave.search({ query: "x", num: 21 }),
      "UNSUPPORTED",
      "brave web num 21",
    );
    await expectSearchError(
      brave.search({ query: "x", page: 11 }),
      "UNSUPPORTED",
      "brave page 11",
    );
  });

  await test("news region: Brave's news country list, checked before dispatch", async () => {
    reset();
    const brave = await createSearchProvider("brave", allProviders.brave);
    await brave.search({ query: "x", type: "news", region: "in" });
    assertEqual(lastRequest().query.country, "IN", "listed country sent");
    const before = requests.length;
    await expectSearchError(
      brave.search({ query: "x", type: "news", region: "ua" }),
      "UNSUPPORTED",
      "brave news region off the list",
    );
    assertEqual(requests.length, before, "unlisted region sent nothing");
    await brave.search({ query: "x", region: "ua" });
    assertEqual(lastRequest().query.country, "UA", "web is not held to it");
  });

  await test("search_lang: listed codes pass, a region suffix is dropped, others are rejected", async () => {
    reset();
    const brave = await createSearchProvider("brave", allProviders.brave);
    await brave.search({ query: "x", language: "en-GB" });
    assertEqual(lastRequest().query.search_lang, "en-gb", "listed as-is");
    await brave.search({ query: "x", language: "en-US" });
    assertEqual(
      lastRequest().query.search_lang,
      "en",
      "unknown suffix dropped",
    );
    await brave.search({ query: "x", language: "zh-TW" });
    assertEqual(lastRequest().query.search_lang, "zh-hant", "alias");
    await brave.search({ query: "x", language: "pt" });
    assertEqual(lastRequest().query.search_lang, "pt-br", "bare-code alias");
    const before = requests.length;
    for (const language of ["xx", "pt-AO"]) {
      await expectSearchError(
        brave.search({ query: "x", language }),
        "UNSUPPORTED",
        "brave unlisted language or regional variant",
      );
    }
    assertEqual(requests.length, before, "unlisted language sent nothing");
  });

  section("tavily");

  await test("web: country name, language, max_results, time_range, Bearer auth", async () => {
    reset();
    const tavily = await createSearchProvider("tavily", allProviders.tavily);
    const res = await tavily.search({
      query: "startup funding",
      region: "us",
      language: "en",
      num: 5,
      timeRange: "month",
    });
    const req = lastRequest();
    assertEqual(req.path, "/tavily/search", "path");
    assertEqual(
      req.headers.authorization,
      `Bearer ${KEYS.tavily}`,
      "auth header",
    );
    assertEqual(req.body.topic, "general", "topic");
    assertEqual(
      req.body.country,
      "united states",
      "ISO code mapped to a country name",
    );
    assertEqual(req.body.language, "en", "language");
    assertEqual(req.body.max_results, 5, "max_results");
    assertEqual(req.body.time_range, "month", "time_range");
    assertEqual(res.results[0].snippet, "tavily content", "content → snippet");
    assertEqual(
      res.results[0].publishedAt,
      "Tue, 11 Mar 2025 17:00:00 GMT",
      "published_date",
    );
    assertEqual(res.costUnits, 1, "usage.credits");
  });

  await test("news + region is rejected; images come from the images list", async () => {
    reset();
    const tavily = await createSearchProvider("tavily", allProviders.tavily);
    await expectSearchError(
      tavily.search({ query: "x", type: "news", region: "us" }),
      "UNSUPPORTED",
      "tavily news region",
    );
    await expectSearchError(
      tavily.search({ query: "x", page: 2 }),
      "UNSUPPORTED",
      "tavily paging",
    );
    const news = await tavily.search({ query: "x", type: "news" });
    assertEqual(lastRequest().body.topic, "news", "news topic");
    assertEqual(news.type, "news", "type echoed");
    const images = await tavily.search({ query: "x", type: "images" });
    assertEqual(lastRequest().body.include_images, true, "include_images");
    assertEqual(images.results.length, 2, "object and string image entries");
    assertEqual(
      images.results[0].imageUrl,
      "https://tv.example/i1.jpg",
      "image url",
    );
    assertEqual(images.results[0].title, "image one", "description as title");
  });

  await test("region uses Tavily's own country list, not a derived name", async () => {
    reset();
    const tavily = await createSearchProvider("tavily", allProviders.tavily);
    // Tavily lists "czech republic", not the locale-data name "czechia". Upper
    // case proves the lookup ignores case.
    await tavily.search({ query: "x", region: "CZ" });
    assertEqual(lastRequest().body.country, "czech republic", "listed name");
    const before = requests.length;
    // "zz" is a well-formed code with no country behind it.
    await expectSearchError(
      tavily.search({ query: "x", region: "zz" }),
      "UNSUPPORTED",
      "tavily unlisted country",
    );
    assertEqual(requests.length, before, "unlisted country sent nothing");
  });

  section("tools through NeuroLink");

  await test("webSearch registered on NeuroLink runs through executeTool", async () => {
    reset();
    const sdk = new NeuroLink({ conversationMemory: { enabled: false } });
    try {
      sdk.registerTools(
        createSearchTools({
          provider: "serper",
          providers: allProviders,
          defaultRegion: "us",
          defaultLanguage: "en",
        }),
      );
      const result: AnyResult = await sdk.executeTool("webSearch", {
        query: "weather",
      });
      assertEqual(result.success, true, "success");
      assertEqual(result.provider, "serper", "provider");
      assertEqual(result.results.length, 2, "results");
      assertEqual(lastRequest().body.gl, "us", "defaultRegion applied");
      assertEqual(lastRequest().body.hl, "en", "defaultLanguage applied");
      assertEqual(result.attempts.length, 1, "one attempt");
    } finally {
      await sdk.shutdown?.().catch(() => {});
    }
  });

  await test("retries once on 429, then succeeds", async () => {
    reset();
    override = (req, nth) =>
      req.path === "/serper/search" && nth === 1
        ? { status: 429, body: { message: "slow down" } }
        : undefined;
    const tools = createSearchTools({
      provider: "serper",
      providers: allProviders,
    });
    const result: AnyResult = await tools.webSearch.execute(
      { query: "x" },
      {} as never,
    );
    assertEqual(result.success, true, "success after retry");
    assertEqual(
      requests.filter((r) => r.path === "/serper/search").length,
      2,
      "exactly two requests",
    );
  });

  await test("a 429 with an HTTP-date Retry-After is retried at that time", async () => {
    reset();
    override = (_req, nth) =>
      nth === 1
        ? {
            status: 429,
            body: { message: "slow down" },
            headers: {
              "retry-after": new Date(Date.now() - 1000).toUTCString(),
            },
          }
        : undefined;
    const serper = await createSearchProvider("serper", {
      ...allProviders.serper,
      retryDelayMs: 5000,
    });
    const started = Date.now();
    const res = await serper.search({ query: "x" });
    assertEqual(res.results.length, 2, "served by the retry");
    assertEqual(requests.length, 2, "exactly two requests");
    assert(
      Date.now() - started < 2500,
      "the header's date set the delay, not retryDelayMs",
    );
  });

  await test("5xx twice falls back in configured order and records attempts", async () => {
    reset();
    override = (req) =>
      req.path === "/serper/search" || req.path === "/exa/search"
        ? { status: 503, body: { message: "unavailable" } }
        : undefined;
    const tools = createSearchTools({
      provider: "serper",
      fallback: ["exa", "brave", "tavily"],
      providers: allProviders,
    });
    const result: AnyResult = await tools.webSearch.execute(
      { query: "x" },
      {} as never,
    );
    assertEqual(result.success, true, "fallback succeeded");
    assertEqual(result.provider, "brave", "brave served it");
    assertEqual(
      result.attempts.map((a: { provider: string }) => a.provider).join(","),
      "serper,exa,brave",
      "attempt order",
    );
    assertEqual(result.attempts[0].code, "HTTP_ERROR", "serper code");
    assertEqual(
      requests.filter((r) => r.path === "/serper/search").length,
      1,
      "a POST is not retried on 5xx",
    );
    assert(
      !requests.some((r) => r.path.startsWith("/tavily")),
      "tavily never reached",
    );
  });

  section("request hardening");

  await test("a redirect is refused and the key never reaches its target", async () => {
    reset();
    override = (req) =>
      req.path.startsWith("/leak")
        ? { status: 200, body: { organic: [], organic_results: [] } }
        : {
            status: 302,
            body: "",
            headers: { location: `${BASE}/leak/target?from=${req.method}` },
          };
    const serper = await createSearchProvider("serper", allProviders.serper);
    const posted = await searchErrorOf(serper.search({ query: "x" }), "POST");
    assertEqual(posted.code, "HTTP_ERROR", "POST redirect code");
    assertEqual(posted.status, 302, "POST redirect status");
    assert(posted.message.includes("redirect"), "message names the redirect");
    const serpapi = await createSearchProvider("serpapi", allProviders.serpapi);
    const got = await searchErrorOf(serpapi.search({ query: "x" }), "GET");
    assertEqual(got.code, "HTTP_ERROR", "GET redirect code");
    assertEqual(requests.length, 2, "one request each, no retry, no follow");
    assert(
      !requests.some((r) => r.path.startsWith("/leak")),
      "the redirect target was contacted",
    );
  });

  await test("a redirect is refused on its status, without waiting for a body", async () => {
    reset();
    override = () => ({
      status: 302,
      body: "",
      headers: { location: `${BASE}/leak/target` },
      hang: true,
    });
    const serper = await createSearchProvider("serper", {
      ...allProviders.serper,
      timeoutMs: 5000,
    });
    const started = Date.now();
    const error = await searchErrorOf(serper.search({ query: "x" }), "hang");
    assertEqual(error.code, "HTTP_ERROR", "code");
    assertEqual(error.status, 302, "status");
    assert(Date.now() - started < 2500, "did not wait for the body");
  });

  await test("a loopback baseUrl is reached directly, never through a proxy", async () => {
    reset();
    const saved = { ...process.env };
    try {
      for (const name of [...PROXY_ENV, "NO_PROXY", "no_proxy"]) {
        delete process.env[name];
      }
      const proxy = `http://127.0.0.1:${await closedPort()}`;
      process.env.HTTP_PROXY = proxy;
      process.env.ALL_PROXY = proxy;
      const serper = await createSearchProvider("serper", allProviders.serper);
      const res = await serper.search({ query: "x" });
      assertEqual(res.results.length, 2, "served by the stand-in");
      assertEqual(
        lastRequest().headers["x-api-key"],
        KEYS.serper,
        "the key went straight to the loopback endpoint",
      );
    } finally {
      for (const name of [...PROXY_ENV, "NO_PROXY", "no_proxy"]) {
        if (saved[name] === undefined) {
          delete process.env[name];
        } else {
          process.env[name] = saved[name];
        }
      }
    }
  });

  await test("a baseUrl with a query string keeps it; the route joins the path", async () => {
    reset();
    const serper = await createSearchProvider("serper", {
      ...allProviders.serper,
      baseUrl: `${BASE}/serper?tenant=demo`,
    });
    await serper.search({ query: "x" });
    assertEqual(lastRequest().path, "/serper/search", "POST route in the path");
    assertEqual(lastRequest().query.tenant, "demo", "POST query kept");
    const serpapi = await createSearchProvider("serpapi", {
      ...allProviders.serpapi,
      baseUrl: `${BASE}/serpapi/?tenant=demo#frag`,
    });
    await serpapi.search({ query: "x" });
    const req = lastRequest();
    assertEqual(req.path, "/serpapi/search.json", "GET route in the path");
    assertEqual(req.query.tenant, "demo", "GET query kept");
    assertEqual(req.query.engine, "google", "request params added to it");
  });

  await test("the key a request carried is redacted, even if the env key changed", async () => {
    reset();
    const sent = "first-env-key-value";
    override = (req) => ({
      status: 401,
      body: { error: `Invalid API key: ${req.query.api_key}` },
      delayMs: 200,
    });
    process.env.SERPAPI_API_KEY = sent;
    try {
      const serpapi = await createSearchProvider("serpapi", {
        ...allProviders.serpapi,
        apiKey: undefined,
      });
      const pending = searchErrorOf(serpapi.search({ query: "x" }), "rotated");
      await new Promise((r) => setTimeout(r, 50));
      process.env.SERPAPI_API_KEY = "second-env-key-value";
      const error = await pending;
      assertEqual(error.code, "HTTP_ERROR", "code");
      assertEqual(lastRequest().query.api_key, sent, "the first key was sent");
      assert(!error.message.includes(sent), "the sent key leaked");
      assert(error.message.includes("[REDACTED]"), "key is redacted");
    } finally {
      delete process.env.SERPAPI_API_KEY;
    }
  });

  await test("vendor text is redacted before it is shortened", async () => {
    reset();
    const key = "k9k9k9k9k9k9k9k9k9k9";
    for (const body of [
      { error: `${"x".repeat(281)}${key}` },
      `${"x".repeat(281)}${key}`,
    ]) {
      override = () => ({ status: 401, body });
      const serpapi = await createSearchProvider("serpapi", {
        ...allProviders.serpapi,
        apiKey: key,
      });
      const error = await searchErrorOf(serpapi.search({ query: "x" }), "cut");
      assertEqual(error.code, "HTTP_ERROR", "code");
      assert(!error.message.includes("k9k9"), "a key prefix leaked");
    }
  });

  await test("a transport error never echoes the api_key", async () => {
    reset();
    const dead = `http://127.0.0.1:${await closedPort()}/serpapi`;
    const probe = await createSearchProvider("serpapi", {
      apiKey: KEYS.serpapi,
      baseUrl: dead,
      maxRetries: 0,
    });
    const plain = await searchErrorOf(probe.search({ query: "x" }), "probe");
    assertEqual(plain.code, "NETWORK", "connection refused is NETWORK");
    // Use the transport's own error text as the key: it is then certain to
    // appear in the message the provider builds.
    const transportText = plain.message.split("request failed: ")[1] ?? "";
    assert(transportText.length > 0, "transport text present");
    const keyed = await createSearchProvider("serpapi", {
      apiKey: transportText,
      baseUrl: dead,
      maxRetries: 0,
    });
    const error = await searchErrorOf(keyed.search({ query: "x" }), "keyed");
    assertEqual(error.code, "NETWORK", "code");
    assert(!error.message.includes(transportText), "key leaked into message");
    assert(error.message.includes("[REDACTED]"), "key is redacted");
  });

  await test("a SerpApi error body never echoes the api_key, raw or URL-encoded", async () => {
    reset();
    const key = "serp api+key/1!";
    const formEncoded = new URLSearchParams({ k: key }).toString().slice(2);
    override = (req) => ({
      status: 200,
      body: {
        error: `Invalid API key ${req.query.api_key} in /search.json?api_key=${encodeURIComponent(key)} or ?api_key=${formEncoded}`,
      },
    });
    const serpapi = await createSearchProvider("serpapi", {
      ...allProviders.serpapi,
      apiKey: key,
    });
    const error = await searchErrorOf(serpapi.search({ query: "x" }), "body");
    assertEqual(error.code, "BAD_RESPONSE", "code");
    assertEqual(lastRequest().query.api_key, key, "the key was sent");
    assert(!error.message.includes(key), "raw key leaked");
    assert(
      !error.message.includes(encodeURIComponent(key)),
      "encoded key leaked",
    );
    assert(formEncoded.includes("%21"), "the form encoding differs");
    assert(!error.message.includes(formEncoded), "form-encoded key leaked");
    assertEqual(
      error.message.split("[REDACTED]").length - 1,
      3,
      "all three echoes redacted",
    );
  });

  await test("baseUrl: https required, plain http only for loopback hosts", async () => {
    reset();
    for (const baseUrl of [
      "http://search.example.test/serper",
      "ftp://search.example.test",
      "not a url",
    ]) {
      const provider = await createSearchProvider("serper", {
        apiKey: KEYS.serper,
        baseUrl,
      });
      const error = await searchErrorOf(provider.search({ query: "x" }), "url");
      assertEqual(error.code, "NOT_CONFIGURED", "refused baseUrl code");
      assert(error.message.includes("https"), "message asks for https");
      assert(!error.message.includes("example.test"), "baseUrl echoed");
    }
    // Loopback hosts pass the gate: the failure is the closed port, not config.
    const port = await closedPort();
    for (const host of ["localhost", "127.0.0.1", "[::1]"]) {
      const provider = await createSearchProvider("serper", {
        apiKey: KEYS.serper,
        baseUrl: `http://${host}:${port}`,
        maxRetries: 0,
      });
      const error = await searchErrorOf(
        provider.search({ query: "x" }),
        "loopback",
      );
      assertEqual(error.code, "NETWORK", "loopback http is attempted");
    }
    assertEqual(requests.length, 0, "nothing reached the stand-in");

    const tools = createSearchTools({
      provider: "serper",
      fallback: ["brave"],
      providers: {
        ...allProviders,
        serper: { apiKey: KEYS.serper, baseUrl: "http://search.example.test" },
      },
    });
    const result: AnyResult = await tools.webSearch.execute(
      { query: "x" },
      {} as never,
    );
    assertEqual(result.success, true, "fallback served the call");
    assertEqual(result.provider, "brave", "brave served it");
    assertEqual(result.attempts[0].code, "NOT_CONFIGURED", "serper refused");
  });

  await test("a response over the byte cap is BAD_RESPONSE", async () => {
    reset();
    const big = (bytes: number) => ({
      organic: [{ title: "t", link: "https://big.example/", snippet: "s" }],
      padding: "x".repeat(bytes),
    });
    override = () => ({ status: 200, body: big(4 * 1024 * 1024) });
    const byDefault = await createSearchProvider("serper", allProviders.serper);
    const error = await searchErrorOf(
      byDefault.search({ query: "x" }),
      "default cap",
    );
    assertEqual(error.code, "BAD_RESPONSE", "default cap code");
    assert(error.message.includes("maxResponseBytes"), "names the option");

    override = () => ({ status: 200, body: big(4096) });
    const tight = await createSearchProvider("serper", {
      ...allProviders.serper,
      maxResponseBytes: 2048,
    });
    await expectSearchError(
      tight.search({ query: "x" }),
      "BAD_RESPONSE",
      "configured cap",
    );
    const roomy = await createSearchProvider("serper", {
      ...allProviders.serper,
      maxResponseBytes: 8192,
    });
    const ok = await roomy.search({ query: "x" });
    assertEqual(ok.results.length, 1, "a body under the cap is served");

    // An oversized error body still reports its status.
    override = () => ({ status: 500, body: "y".repeat(4096) });
    const failed = await searchErrorOf(
      tight.search({ query: "x" }),
      "oversized error body",
    );
    assertEqual(failed.code, "HTTP_ERROR", "error status wins");
    assertEqual(failed.status, 500, "status");
  });

  await test("includeRaw attaches the body up to maxRawBytes, a marker above it", async () => {
    reset();
    const tools = createSearchTools({
      provider: "serper",
      providers: allProviders,
      includeRaw: true,
    });
    const small: AnyResult = await tools.webSearch.execute(
      { query: "x" },
      {} as never,
    );
    assertEqual(small.raw.credits, 1, "small body attached whole");

    override = () => ({
      status: 200,
      body: {
        organic: [{ title: "t", link: "https://big.example/", snippet: "s" }],
        padding: "x".repeat(300 * 1024),
      },
    });
    const large: AnyResult = await tools.webSearch.execute(
      { query: "x" },
      {} as never,
    );
    assertEqual(large.success, true, "the search still succeeds");
    assertEqual(large.results.length, 1, "results are still normalized");
    assertEqual(large.raw.omitted, true, "oversized raw replaced by a marker");
    assert(large.raw.bytes > 256 * 1024, "marker reports the size");
    assertEqual(large.raw.padding, undefined, "the body is not attached");

    const raised = await createSearchProvider("serper", {
      ...allProviders.serper,
      maxRawBytes: 1024 * 1024,
    });
    const whole = await raised.search({ query: "x", includeRaw: true });
    assertEqual(
      (whole.raw as { padding: string }).padding.length,
      300 * 1024,
      "a raised limit attaches the body",
    );

    // The limit counts the bytes received, not the re-serialised body.
    const compact = JSON.stringify({
      organic: [{ title: "t", link: "https://small.example/", snippet: "s" }],
      credits: 1,
    });
    const padded = `${compact}${" ".repeat(400)}`;
    assert(compact.length < 256, "fixture fits the limit when compact");
    const tight = await createSearchProvider("serper", {
      ...allProviders.serper,
      maxRawBytes: 256,
    });
    override = () => ({ status: 200, body: padded });
    const marked = await tight.search({ query: "x", includeRaw: true });
    const marker = marked.raw as { omitted?: boolean; bytes?: number };
    assertEqual(marker.omitted, true, "a padded body is over the limit");
    assertEqual(marker.bytes, padded.length, "marker reports bytes received");
    override = () => ({ status: 200, body: compact });
    const fits = await tight.search({ query: "x", includeRaw: true });
    assertEqual(
      (fits.raw as { credits?: number }).credits,
      1,
      "a compact body within the limit is attached",
    );
  });

  await test("5xx: a GET is retried, a POST only with retryPostOn5xx", async () => {
    reset();
    override = (_req, nth) =>
      nth === 1 ? { status: 503, body: { message: "unavailable" } } : undefined;
    const serper = await createSearchProvider("serper", allProviders.serper);
    const error = await searchErrorOf(serper.search({ query: "x" }), "POST");
    assertEqual(error.code, "HTTP_ERROR", "POST 5xx surfaces");
    assertEqual(requests.length, 1, "POST sent once");

    reset();
    override = (_req, nth) =>
      nth === 1 ? { status: 503, body: { message: "unavailable" } } : undefined;
    const brave = await createSearchProvider("brave", allProviders.brave);
    const served = await brave.search({ query: "x" });
    assertEqual(served.results.length, 1, "GET succeeded on the retry");
    assertEqual(requests.length, 2, "GET sent twice");

    reset();
    override = (_req, nth) =>
      nth === 1 ? { status: 503, body: { message: "unavailable" } } : undefined;
    const optedIn = await createSearchProvider("serper", {
      ...allProviders.serper,
      retryPostOn5xx: true,
    });
    const retried = await optedIn.search({ query: "x" });
    assertEqual(retried.results.length, 2, "POST succeeded on the retry");
    assertEqual(requests.length, 2, "opted-in POST sent twice");
  });

  await test("region and language are vetted and lower-cased at the tool boundary", async () => {
    reset();
    const tools = createSearchTools({
      provider: "serper",
      fallback: ["brave"],
      providers: allProviders,
    });
    for (const [field, value] of [
      ["region", "USA"],
      ["region", "u1"],
      ["language", "english"],
      ["language", "en_US"],
    ]) {
      const rejected: AnyResult = await tools.webSearch.execute(
        { query: "x", [field]: value },
        {} as never,
      );
      assertEqual(rejected.success, false, `${field} rejected`);
      assertEqual(rejected.code, "INVALID_INPUT", `${field} code`);
      assertEqual(rejected.attempts.length, 0, `${field}: no provider tried`);
      assert(
        String(rejected.error).startsWith(`invalid input: ${field}: must be`),
        `${field}: error names the field and the expected form`,
      );
    }
    assertEqual(requests.length, 0, "nothing sent for rejected input");

    const accepted: AnyResult = await tools.webSearch.execute(
      { query: "x", region: " DE ", language: "PT-br" },
      {} as never,
    );
    assertEqual(accepted.success, true, "mixed-case codes accepted");
    assertEqual(lastRequest().body.gl, "de", "region lower-cased");
    assertEqual(lastRequest().body.hl, "pt-br", "language lower-cased");
  });

  section("tool fallback chain");

  await test("an unsupported type falls through to a provider that supports it", async () => {
    reset();
    const tools = createSearchTools({
      provider: "brave",
      fallback: ["serper"],
      providers: allProviders,
    });
    const result: AnyResult = await tools.webSearch.execute(
      { query: "x", type: "images" },
      {} as never,
    );
    assertEqual(result.success, true, "success");
    assertEqual(result.provider, "serper", "serper served images");
    assertEqual(result.attempts[0].code, "UNSUPPORTED", "brave unsupported");
  });

  await test("invalid input stops the chain instead of burning fallbacks", async () => {
    reset();
    const tools = createSearchTools({
      provider: "serper",
      fallback: ["brave"],
      providers: allProviders,
      defaultRegion: "USA",
    });
    const result: AnyResult = await tools.webSearch.execute(
      { query: "x" },
      {} as never,
    );
    assertEqual(result.success, false, "failure");
    assertEqual(result.code, "INVALID_INPUT", "code");
    assertEqual(result.attempts.length, 1, "no fallback attempted");
    assertEqual(requests.length, 0, "no request sent");
    const schemaReject: AnyResult = await tools.webSearch.execute(
      { query: "", num: 0 },
      {} as never,
    );
    assertEqual(schemaReject.code, "INVALID_INPUT", "schema validation");
    assert(String(schemaReject.error).includes("num"), "names the bad field");
    assertEqual(requests.length, 0, "schema rejection sent nothing");
  });

  await test("no provider named: the first configured one is used", async () => {
    reset();
    const tools = createSearchTools({
      providers: { tavily: allProviders.tavily },
    });
    const result: AnyResult = await tools.webSearch.execute(
      { query: "x" },
      {} as never,
    );
    assertEqual(result.success, true, "success");
    assertEqual(result.provider, "tavily", "tavily is the only configured one");
    process.env.BRAVE_SEARCH_API_KEY = KEYS.brave;
    try {
      // brave has a key here; the providers map still decides its baseUrl.
      const both = createSearchTools({
        providers: {
          brave: { baseUrl: `${BASE}/brave` },
          tavily: allProviders.tavily,
        },
      });
      const r2: AnyResult = await both.webSearch.execute(
        { query: "x" },
        {} as never,
      );
      assertEqual(
        r2.provider,
        "brave",
        "providers-map order first, env key honoured",
      );
      assertEqual(
        lastRequest().headers["x-subscription-token"],
        KEYS.brave,
        "env key used",
      );
    } finally {
      delete process.env.BRAVE_SEARCH_API_KEY;
    }
  });

  await test("nothing configured: a NOT_CONFIGURED result, never a throw", async () => {
    reset();
    const tools = createSearchTools({});
    const result: AnyResult = await tools.webSearch.execute(
      { query: "x" },
      {} as never,
    );
    assertEqual(result.success, false, "failure");
    assertEqual(result.code, "NOT_CONFIGURED", "code");
    assert(
      typeof result.error === "string" && result.error.length > 0,
      "error text",
    );
    const named = createSearchTools({ provider: "serper" });
    const r2: AnyResult = await named.webSearch.execute(
      { query: "x" },
      {} as never,
    );
    assertEqual(r2.code, "NOT_CONFIGURED", "named but keyless");
    assert(String(r2.error).includes("SERPER_API_KEY"), "names the env var");
    const unknown = createSearchTools({ provider: "nope" });
    const r3: AnyResult = await unknown.webSearch.execute(
      { query: "x" },
      {} as never,
    );
    assertEqual(r3.code, "UNKNOWN_PROVIDER", "unknown provider");
  });

  await test("timeouts surface as a TIMEOUT result", async () => {
    reset();
    override = () => ({
      status: 200,
      body: FIXTURES["/serper/search"],
      delayMs: 1500,
    });
    const tools = createSearchTools({
      provider: "serper",
      providers: allProviders,
      timeoutMs: 200,
    });
    const started = Date.now();
    const result: AnyResult = await tools.webSearch.execute(
      { query: "x" },
      {} as never,
    );
    assertEqual(result.success, false, "failure");
    assertEqual(result.code, "TIMEOUT", "code");
    assert(
      Date.now() - started < 1200,
      "returned at the timeout, not after the reply",
    );
  });

  await test("the first failure of a sent request is the result code", async () => {
    reset();
    override = (req) =>
      req.path === "/serper/search"
        ? { status: 503, body: { message: "unavailable" } }
        : undefined;
    const tools = createSearchTools({
      provider: "serper",
      // brave has no key here, so it is skipped as NOT_CONFIGURED.
      fallback: ["brave"],
      providers: { serper: allProviders.serper },
    });
    const result: AnyResult = await tools.webSearch.execute(
      { query: "x" },
      {} as never,
    );
    assertEqual(result.success, false, "failure");
    assertEqual(result.attempts.length, 2, "both providers recorded");
    assertEqual(result.attempts[1].code, "NOT_CONFIGURED", "fallback keyless");
    assertEqual(result.code, "HTTP_ERROR", "the sent request's failure wins");
  });

  await test("num above a provider's cap is clamped by the tool, rejected by the provider", async () => {
    reset();
    const tools = createSearchTools({
      provider: "brave",
      providers: allProviders,
    });
    const result: AnyResult = await tools.webSearch.execute(
      { query: "x", num: 50 },
      {} as never,
    );
    assertEqual(result.success, true, "clamped call succeeds");
    assertEqual(lastRequest().query.count, "20", "count clamped to 20");
    const brave = await createSearchProvider("brave", allProviders.brave);
    assertEqual(brave.maxResults?.("news"), 50, "news cap");
    await expectSearchError(
      brave.search({ query: "x", num: 50 }),
      "UNSUPPORTED",
      "programmatic over-limit num",
    );
  });

  await test("an abort signal cancels the request and stops the fallback chain", async () => {
    reset();
    override = () => ({
      status: 200,
      body: FIXTURES["/serper/search"],
      delayMs: 1500,
    });
    const tools = createSearchTools({
      provider: "serper",
      fallback: ["brave"],
      providers: allProviders,
    });
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 100);
    const started = Date.now();
    const result: AnyResult = await tools.webSearch.execute(
      { query: "x" },
      { abortSignal: controller.signal },
    );
    clearTimeout(timer);
    assertEqual(result.success, false, "failure");
    assertEqual(result.code, "ABORTED", "code");
    assert(Date.now() - started < 1200, "returned at the abort, not the reply");
    assertEqual(result.attempts.length, 1, "only the first provider tried");
    assert(
      !requests.some((r) => r.path.startsWith("/brave")),
      "an aborted call must not fall back",
    );

    reset();
    const already = new AbortController();
    already.abort();
    const r2: AnyResult = await tools.webSearch.execute(
      { query: "x" },
      { abortSignal: already.signal },
    );
    assertEqual(r2.code, "ABORTED", "pre-aborted signal");
    assertEqual(requests.length, 0, "a pre-aborted call sends nothing");

    // A signal from a polyfill or another realm is no `instanceof AbortSignal`.
    const foreign = {
      aborted: true,
      reason: new Error("cancelled elsewhere"),
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
    };
    const r3: AnyResult = await tools.webSearch.execute({ query: "x" }, {
      abortSignal: foreign,
    } as never);
    assertEqual(r3.code, "ABORTED", "signal recognised by shape");
    assertEqual(requests.length, 0, "a foreign aborted signal sends nothing");

    // Programmatic use keeps fetch semantics: the abort reason is rethrown.
    reset();
    override = () => ({
      status: 200,
      body: FIXTURES["/serper/search"],
      delayMs: 1500,
    });
    const serper = await createSearchProvider("serper", allProviders.serper);
    const direct = new AbortController();
    const reason = new Error("caller cancelled");
    setTimeout(() => direct.abort(reason), 50);
    let caught: unknown;
    try {
      await serper.search({ query: "x", signal: direct.signal });
    } catch (error) {
      caught = error;
    }
    assert(caught === reason, "the caller's abort reason is rethrown");
  });

  await test("an abort while a provider factory loads dispatches nothing", async () => {
    // A fresh process, so the slow custom provider stays out of this registry.
    const script = `
      import { SearchProviderRegistry, createSearchTools } from ${JSON.stringify(DIST_ENTRY)};
      let searched = 0;
      SearchProviderRegistry.register("slowload", async () => {
        await new Promise((r) => setTimeout(r, 300));
        return {
          name: "slowload",
          supportedTypes: ["web"],
          supportsFindSimilar: false,
          isConfigured: () => true,
          search: async (o) => { searched++; return { provider: "slowload", query: o.query, type: "web", results: [] }; },
        };
      });
      const controller = new AbortController();
      setTimeout(() => controller.abort(), 50);
      const out = await createSearchTools({ provider: "slowload" }).webSearch.execute({ query: "x" }, { abortSignal: controller.signal });
      console.log("RESULT " + JSON.stringify({ success: out.success, code: out.code, searched }));
      process.exit(0);
    `;
    const { stdout } = await execFileAsync(
      process.execPath,
      ["--input-type=module", "-e", script],
      { timeout: 25_000 },
    );
    const line = present(
      stdout.split("\n").find((l) => l.startsWith("RESULT ")),
      "child result line",
    );
    const parsed: unknown = JSON.parse(line.slice("RESULT ".length));
    const got = parsed as {
      success?: boolean;
      code?: string;
      searched?: number;
    };
    assertEqual(got.success, false, "an aborted call is not a success");
    assertEqual(got.code, "ABORTED", "code");
    assertEqual(got.searched, 0, "the provider was never called");
  });

  section("registry overrides");

  await test("a built-in replaced before first use stays replaced", async () => {
    // Runs in a fresh process, where nothing has read the built-ins before the
    // replacement is registered.
    const script = `
      import { SearchProviderRegistry, createSearchTools } from ${JSON.stringify(DIST_ENTRY)};
      const custom = {
        name: "serper",
        supportedTypes: ["web"],
        supportsFindSimilar: false,
        isConfigured: () => true,
        search: async (o) => ({ provider: "custom-serper", query: o.query, type: "web", results: [] }),
      };
      SearchProviderRegistry.register("serper", async () => custom);
      const available = SearchProviderRegistry.getAvailable();
      const out = await createSearchTools({ provider: "serper" }).webSearch.execute({ query: "x" });
      console.log("RESULT " + JSON.stringify({ provider: out.provider, success: out.success, count: available.length, exa: available.includes("exa") }));
      process.exit(0);
    `;
    const env = { ...process.env };
    for (const name of ENV_KEYS) {
      delete env[name];
    }
    const { stdout } = await execFileAsync(
      process.execPath,
      ["--input-type=module", "-e", script],
      { env, timeout: 25_000 },
    );
    const line = present(
      stdout.split("\n").find((l) => l.startsWith("RESULT ")),
      "child result line",
    );
    const parsed: unknown = JSON.parse(line.slice("RESULT ".length));
    const got = parsed as {
      provider?: string;
      success?: boolean;
      count?: number;
      exa?: boolean;
    };
    assertEqual(got.success, true, "custom provider answered");
    assertEqual(got.provider, "custom-serper", "the replacement is used");
    assertEqual(got.count, 5, "the other built-ins are still registered");
    assertEqual(got.exa, true, "exa still registered");
  });

  await test('a "serpapi" without rawEngine is refused by createSearchProvider', async () => {
    const script = `
      import { SearchProviderRegistry, createSearchProvider } from ${JSON.stringify(DIST_ENTRY)};
      SearchProviderRegistry.register("serpapi", async () => ({
        name: "serpapi",
        supportedTypes: ["web"],
        supportsFindSimilar: false,
        isConfigured: () => true,
        search: async (o) => ({ provider: "serpapi", query: o.query, type: "web", results: [] }),
      }));
      let code = "none";
      try { await createSearchProvider("serpapi"); } catch (e) { code = e.code; }
      const viaRegistry = await SearchProviderRegistry.create("serpapi");
      console.log("RESULT " + JSON.stringify({ code, registryName: viaRegistry.name }));
      process.exit(0);
    `;
    const { stdout } = await execFileAsync(
      process.execPath,
      ["--input-type=module", "-e", script],
      { timeout: 25_000 },
    );
    const line = present(
      stdout.split("\n").find((l) => l.startsWith("RESULT ")),
      "child result line",
    );
    const parsed: unknown = JSON.parse(line.slice("RESULT ".length));
    const got = parsed as { code?: string; registryName?: string };
    assertEqual(got.code, "UNSUPPORTED", "typed factory refuses it");
    assertEqual(got.registryName, "serpapi", "the registry still creates it");
  });

  section("findSimilar support matrix");

  await test("findSimilar: offered only when reachable, fallback to exa works", async () => {
    reset();
    const only = createSearchTools({
      provider: "serper",
      providers: allProviders,
    });
    assert(
      only.findSimilar === undefined,
      "no findSimilar when neither the provider nor a fallback supports it",
    );
    assert(!("findSimilar" in only), "the key itself is absent");
    const withFallback = createSearchTools({
      provider: "serper",
      fallback: ["exa"],
      providers: allProviders,
    });
    const viaFallback = present(withFallback.findSimilar, "findSimilar tool");
    const r2: AnyResult = await viaFallback.execute(
      { url: "https://seed.example/", num: 2 },
      {} as never,
    );
    assertEqual(r2.success, true, "exa can");
    assertEqual(r2.provider, "exa", "provider");
    assertEqual(lastRequest().path, "/exa/findSimilar", "path");
    assertEqual(r2.attempts[0].code, "UNSUPPORTED", "serper recorded first");
    const auto = createSearchTools({ providers: allProviders });
    const autoTool = present(auto.findSimilar, "auto findSimilar tool");
    const r3: AnyResult = await autoTool.execute(
      { url: "https://seed.example/" },
      {} as never,
    );
    assertEqual(r3.provider, "exa", "auto-picks the capable provider");
    const none = createSearchTools({
      providers: { serper: allProviders.serper },
    });
    assert(
      none.findSimilar === undefined,
      "no findSimilar when no capable provider has a key",
    );
    const bad: AnyResult = await autoTool.execute(
      { url: "not a url" },
      {} as never,
    );
    assertEqual(bad.code, "INVALID_INPUT", "bad url");
  });

  await test("a map without findSimilar registers cleanly on NeuroLink", async () => {
    const sdk = new NeuroLink({ conversationMemory: { enabled: false } });
    try {
      sdk.registerTools(
        createSearchTools({ provider: "serper", providers: allProviders }),
      );
      const tools = await sdk.getAllAvailableTools();
      const names = tools.map((t: { name: string }) => t.name);
      assert(names.includes("webSearch"), "webSearch registered");
      assert(!names.includes("findSimilar"), "findSimilar must not be offered");
    } finally {
      await sdk.shutdown?.().catch(() => {});
    }
  });

  server.closeAllConnections();
  server.close();
});
