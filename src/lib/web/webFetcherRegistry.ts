/**
 * Web Fetcher Registry
 *
 * Holds the factory for every fetcher backend the web toolkit can use. Each
 * built-in factory loads its module with a dynamic import, on first use.
 * A custom backend is added with `register(name, factory, metadata)` and
 * named in `createWebTools({ fetcher: name })` or in `fallback`.
 */

import type {
  WebFetcher,
  WebFetcherFactory,
  WebFetcherMetadata,
  WebFetcherOptions,
  WebFetcherRegistration,
} from "../types/index.js";
import { logger } from "../utils/logger.js";

const BUILTIN_METADATA: Record<string, WebFetcherMetadata> = {
  builtin: {
    description:
      "Direct HTTP fetch through the SSRF-guarded downloader, with local HTML → markdown extraction.",
    envVars: [],
    remote: false,
  },
  firecrawl: {
    description:
      "Firecrawl v2 scrape API. The Firecrawl server fetches the page, so it — not this process — follows redirects and resolves DNS.",
    envVars: ["FIRECRAWL_API_KEY", "FIRECRAWL_BASE_URL"],
    remote: true,
  },
  crawl4ai: {
    description:
      "Self-hosted Crawl4AI REST server. The server fetches the page, so it — not this process — follows redirects and resolves DNS; its egress policy applies.",
    envVars: ["CRAWL4AI_URL", "CRAWL4AI_API_TOKEN"],
    remote: true,
  },
  jina: {
    description: "Jina Reader (r.jina.ai).",
    envVars: ["JINA_API_KEY"],
    remote: true,
  },
};

export class WebFetcherRegistry {
  private static instance: WebFetcherRegistry | null = null;
  private readonly entries = new Map<string, WebFetcherRegistration>();

  private constructor() {
    this.registerBuiltins();
  }

  static getInstance(): WebFetcherRegistry {
    if (!WebFetcherRegistry.instance) {
      WebFetcherRegistry.instance = new WebFetcherRegistry();
    }
    return WebFetcherRegistry.instance;
  }

  /** Drop every custom registration and restore the built-ins. */
  static resetInstance(): void {
    WebFetcherRegistry.instance = null;
  }

  /**
   * Register a fetcher backend under `name`, replacing a custom one of the
   * same name. Replacing a built-in needs `{ override: true }`, because
   * `builtin` is the SSRF-guarded downloader.
   */
  register(
    name: string,
    factory: WebFetcherFactory,
    metadata: WebFetcherMetadata = { description: name },
    options: { override?: boolean } = {},
  ): void {
    const key = name.trim().toLowerCase();
    if (!key) {
      throw new Error("WebFetcherRegistry: fetcher name must be non-empty");
    }
    if (
      key in BUILTIN_METADATA &&
      this.entries.has(key) &&
      options.override !== true
    ) {
      throw new Error(
        `WebFetcherRegistry: "${key}" is a built-in fetcher; pass { override: true } to replace it`,
      );
    }
    if (typeof factory !== "function") {
      throw new Error(
        `WebFetcherRegistry: factory for "${name}" must be a function`,
      );
    }
    this.entries.set(key, { factory, metadata });
    if (logger.shouldLog("debug")) {
      logger.debug(`[WebFetcherRegistry] registered fetcher "${key}"`);
    }
  }

  unregister(name: string): boolean {
    return this.entries.delete(name.trim().toLowerCase());
  }

  has(name: string): boolean {
    return this.entries.has(name.trim().toLowerCase());
  }

  list(): Array<{ name: string; metadata: WebFetcherMetadata }> {
    return Array.from(this.entries.entries()).map(([name, entry]) => ({
      name,
      metadata: entry.metadata,
    }));
  }

  /** Build a fetcher instance from its registered factory. */
  async create(
    name: string,
    options: WebFetcherOptions = {},
  ): Promise<WebFetcher> {
    const entry = this.entries.get(name.trim().toLowerCase());
    if (!entry) {
      throw new Error(
        `Unknown web fetcher "${name}". Registered: ${Array.from(this.entries.keys()).join(", ")}`,
      );
    }
    return entry.factory(options);
  }

  private registerBuiltins(): void {
    this.register(
      "builtin",
      async (options) => {
        const { createBuiltinFetcher } =
          await import("./fetchers/builtinFetcher.js");
        return createBuiltinFetcher(options);
      },
      BUILTIN_METADATA.builtin,
    );
    this.register(
      "firecrawl",
      async (options) => {
        const { createFirecrawlFetcher } =
          await import("./fetchers/firecrawlFetcher.js");
        return createFirecrawlFetcher(options);
      },
      BUILTIN_METADATA.firecrawl,
    );
    this.register(
      "crawl4ai",
      async (options) => {
        const { createCrawl4aiFetcher } =
          await import("./fetchers/crawl4aiFetcher.js");
        return createCrawl4aiFetcher(options);
      },
      BUILTIN_METADATA.crawl4ai,
    );
    this.register(
      "jina",
      async (options) => {
        const { createJinaFetcher } = await import("./fetchers/jinaFetcher.js");
        return createJinaFetcher(options);
      },
      BUILTIN_METADATA.jina,
    );
  }
}
