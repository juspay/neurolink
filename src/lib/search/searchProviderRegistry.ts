/**
 * Registry of search providers. Each built-in is a factory that loads its
 * module with a dynamic import; custom providers register with `register()`.
 */

import type {
  SearchProvider,
  SearchProviderDescriptor,
  SearchProviderFactoryFn,
  SearchProviderName,
  SearchProviderOptions,
  SearchSerpApiProvider,
} from "../types/index.js";
import { logger } from "../utils/logger.js";
import { SearchProviderError } from "./searchErrors.js";
import { credentialEnv } from "../utils/credentialPolicy.js";

/**
 * Rank of each built-in in the default order. Keyed by `SearchProviderName`,
 * so adding a name to that type without ranking it here does not compile.
 */
const DEFAULT_ORDER: Record<SearchProviderName, number> = {
  serper: 0,
  serpapi: 1,
  brave: 2,
  tavily: 3,
  exa: 4,
};

/** Default order used to pick "the first configured provider". */
export const SEARCH_PROVIDER_NAMES: readonly SearchProviderName[] = (
  Object.keys(DEFAULT_ORDER) as SearchProviderName[]
).sort((a, b) => DEFAULT_ORDER[a] - DEFAULT_ORDER[b]);

function hasRawEngine(
  provider: SearchProvider,
): provider is SearchSerpApiProvider {
  return "rawEngine" in provider && typeof provider.rawEngine === "function";
}

export class SearchProviderRegistry {
  private static descriptors = new Map<string, SearchProviderDescriptor>();
  private static registered = false;

  /**
   * Register a provider, or replace one (built-ins included). Built-ins are
   * registered first, so they never overwrite an earlier replacement.
   */
  static register(
    name: string,
    factory: SearchProviderFactoryFn,
    meta: { envVar?: string; supportsFindSimilar?: boolean } = {},
  ): void {
    SearchProviderRegistry.registerDefaults();
    SearchProviderRegistry.descriptors.set(name, {
      name,
      envVar: meta.envVar,
      supportsFindSimilar: meta.supportsFindSimilar ?? false,
      factory,
    });
    logger.debug(`[SearchProviderRegistry] Registered provider: ${name}`);
  }

  /** Register the built-in providers. Idempotent. */
  static registerDefaults(): void {
    if (SearchProviderRegistry.registered) {
      return;
    }
    SearchProviderRegistry.registered = true;
    SearchProviderRegistry.register(
      "serper",
      async (options) => {
        const { SerperSearchProvider } = await import("./providers/serper.js");
        return new SerperSearchProvider(options);
      },
      { envVar: "SERPER_API_KEY" },
    );
    SearchProviderRegistry.register(
      "serpapi",
      async (options) => {
        const { SerpApiSearchProvider } =
          await import("./providers/serpapi.js");
        return new SerpApiSearchProvider(options);
      },
      { envVar: "SERPAPI_API_KEY" },
    );
    SearchProviderRegistry.register(
      "brave",
      async (options) => {
        const { BraveSearchProvider } = await import("./providers/brave.js");
        return new BraveSearchProvider(options);
      },
      { envVar: "BRAVE_SEARCH_API_KEY" },
    );
    SearchProviderRegistry.register(
      "tavily",
      async (options) => {
        const { TavilySearchProvider } = await import("./providers/tavily.js");
        return new TavilySearchProvider(options);
      },
      { envVar: "TAVILY_API_KEY" },
    );
    SearchProviderRegistry.register(
      "exa",
      async (options) => {
        const { ExaSearchProvider } = await import("./providers/exa.js");
        return new ExaSearchProvider(options);
      },
      { envVar: "EXA_API_KEY", supportsFindSimilar: true },
    );
  }

  static async create(
    name: string,
    options: SearchProviderOptions = {},
  ): Promise<SearchProvider> {
    const descriptor = SearchProviderRegistry.get(name);
    if (!descriptor) {
      throw new SearchProviderError(
        "UNKNOWN_PROVIDER",
        `unknown search provider "${name}". Available: ${SearchProviderRegistry.getAvailable().join(", ")}`,
      );
    }
    return descriptor.factory(options);
  }

  static get(name: string): SearchProviderDescriptor | undefined {
    SearchProviderRegistry.registerDefaults();
    return SearchProviderRegistry.descriptors.get(name);
  }

  static has(name: string): boolean {
    return SearchProviderRegistry.get(name) !== undefined;
  }

  static getAvailable(): string[] {
    SearchProviderRegistry.registerDefaults();
    return Array.from(SearchProviderRegistry.descriptors.keys());
  }

  /**
   * Whether a provider has a key, without loading its module: the explicit
   * `apiKey`, else its environment variable. A provider registered without an
   * `envVar` counts as configured.
   */
  static isConfigured(
    name: string,
    options: SearchProviderOptions = {},
  ): boolean {
    const descriptor = SearchProviderRegistry.get(name);
    if (!descriptor) {
      return false;
    }
    if (options.apiKey?.trim()) {
      return true;
    }
    if (!descriptor.envVar) {
      return true;
    }
    return Boolean(credentialEnv(descriptor.envVar)?.trim());
  }
}

/**
 * Create a search provider for programmatic (non-tool) use. `"serpapi"`
 * rejects with `UNSUPPORTED` when re-registered without `rawEngine`.
 *
 * @example
 * const serpapi = await createSearchProvider("serpapi");
 * const trends = await serpapi.rawEngine("google_trends", { q: "coffee" });
 */
export function createSearchProvider(
  name: "serpapi",
  options?: SearchProviderOptions,
): Promise<SearchSerpApiProvider>;
// eslint-disable-next-line no-redeclare -- TS overload signature
export function createSearchProvider(
  name: string,
  options?: SearchProviderOptions,
): Promise<SearchProvider>;
// eslint-disable-next-line no-redeclare -- TS overload implementation
export async function createSearchProvider(
  name: string,
  options: SearchProviderOptions = {},
): Promise<SearchProvider> {
  const provider = await SearchProviderRegistry.create(name, options);
  if (name === "serpapi" && !hasRawEngine(provider)) {
    throw new SearchProviderError(
      "UNSUPPORTED",
      'the provider registered as "serpapi" has no rawEngine; create it with SearchProviderRegistry.create instead',
      { provider: name },
    );
  }
  return provider;
}
