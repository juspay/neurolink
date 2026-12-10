/**
 * Opt-in `webSearch` and `findSimilar` tools over the search provider
 * registry; pass the map to `neurolink.registerTools(...)`. The tools never
 * throw: failures return `{ success: false, error, code, attempts }`.
 * `findSimilar` is included only when a reachable provider supports it. A
 * tool call's abort signal cancels the request and stops the fallback chain.
 */

import { z } from "zod";
import type {
  SearchAttempt,
  SearchErrorCode,
  SearchProvider,
  SearchProviderOptions,
  SearchResponse,
  SearchToolResult,
  SearchType,
  SearchToolsConfig,
  SearchToolDefinition,
  SearchToolsMap,
} from "../types/index.js";
import { logger } from "../utils/logger.js";
import { abortSignalOf } from "../utils/async/withTimeout.js";
import { isSearchProviderError, SearchProviderError } from "./searchErrors.js";
import {
  SEARCH_PROVIDER_NAMES,
  SearchProviderRegistry,
} from "./searchProviderRegistry.js";

const WEB_SEARCH_SCHEMA = z.object({
  query: z
    .string()
    .trim()
    .min(1, { message: "must be a non-empty search string" })
    .describe("The search query."),
  type: z
    .enum(["web", "news", "images"])
    .optional()
    .describe('Result type. Defaults to "web".'),
  region: z
    .string()
    .trim()
    .toLowerCase()
    .regex(/^[a-z]{2}$/, {
      message:
        'must be a two-letter ISO 3166-1 alpha-2 country code such as "us" or "de"; omit it for no country',
    })
    .optional()
    .describe('ISO 3166-1 alpha-2 country code, e.g. "us" or "de".'),
  language: z
    .string()
    .trim()
    .toLowerCase()
    .regex(/^[a-z]{2,3}(-[a-z0-9]{2,8})?$/, {
      message:
        'must be an ISO 639-1 language code, optionally with a region suffix, such as "en" or "pt-br"; omit it for no language',
    })
    .optional()
    .describe('ISO 639-1 language code, e.g. "en" or "fr".'),
  num: z
    .number()
    .int()
    .min(1)
    .max(100)
    .optional()
    .describe(
      "Number of results wanted. Capped at what the search provider allows per call (20 on some).",
    ),
  page: z.number().int().min(1).optional().describe("1-based page."),
  timeRange: z
    .enum(["day", "week", "month", "year"])
    .optional()
    .describe("Only results from this recent window."),
});

const FIND_SIMILAR_SCHEMA = z.object({
  url: z.string().describe("Absolute http(s) URL of the reference page."),
  num: z
    .number()
    .int()
    .min(1)
    .max(100)
    .optional()
    .describe("Number of results wanted."),
});

function invalidInput(
  issues: ReadonlyArray<{ path: PropertyKey[]; message: string }>,
): SearchToolResult {
  return {
    success: false,
    code: "INVALID_INPUT",
    error: `invalid input: ${issues
      .map(
        (issue) =>
          `${issue.path.map(String).join(".") || "input"}: ${issue.message}`,
      )
      .join("; ")}`,
    attempts: [],
  };
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Codes that mean a request reached (or tried to reach) the vendor. */
const REQUEST_CODES: ReadonlySet<SearchErrorCode> = new Set<SearchErrorCode>([
  "RATE_LIMITED",
  "HTTP_ERROR",
  "TIMEOUT",
  "NETWORK",
  "BAD_RESPONSE",
]);

/** `num` clamped to what the provider accepts for this result type. */
function clampNum(
  provider: SearchProvider,
  type: SearchType,
  num: number | undefined,
): number | undefined {
  const max = provider.maxResults?.(type);
  return num !== undefined && max !== undefined ? Math.min(num, max) : num;
}

export function createSearchTools(
  config: SearchToolsConfig = {},
): SearchToolsMap {
  const instances = new Map<string, Promise<SearchProvider>>();

  const optionsFor = (name: string): SearchProviderOptions => {
    const own = config.providers?.[name] ?? {};
    return { ...own, timeoutMs: own.timeoutMs ?? config.timeoutMs };
  };

  const instanceFor = (name: string): Promise<SearchProvider> => {
    let instance = instances.get(name);
    if (!instance) {
      instance = SearchProviderRegistry.create(name, optionsFor(name));
      instances.set(name, instance);
      instance.catch(() => instances.delete(name));
    }
    return instance;
  };

  /** Explicit provider, else the first configured one, then the fallbacks. */
  const chainFor = (needsFindSimilar: boolean): string[] => {
    const supports = (name: string): boolean =>
      !needsFindSimilar ||
      SearchProviderRegistry.get(name)?.supportsFindSimilar === true;
    let primary = config.provider;
    if (!primary) {
      const candidates = [
        ...Object.keys(config.providers ?? {}),
        ...SEARCH_PROVIDER_NAMES,
        ...SearchProviderRegistry.getAvailable(),
      ];
      primary = candidates.find(
        (name) =>
          supports(name) &&
          SearchProviderRegistry.isConfigured(name, optionsFor(name)),
      );
    }
    const chain = [...(primary ? [primary] : []), ...(config.fallback ?? [])];
    return [...new Set(chain)];
  };

  const run = async (
    needsFindSimilar: boolean,
    signal: AbortSignal | undefined,
    call: (provider: SearchProvider) => Promise<SearchResponse>,
  ): Promise<SearchToolResult> => {
    const attempts: SearchAttempt[] = [];
    const fail = (name: string, code: SearchErrorCode, error: string) => {
      attempts.push({ provider: name, ok: false, code, error });
    };
    const aborted = (): SearchToolResult => ({
      success: false,
      code: "ABORTED",
      error: "search aborted",
      attempts,
    });
    const chain = chainFor(needsFindSimilar);
    if (chain.length === 0) {
      const known = needsFindSimilar
        ? SearchProviderRegistry.getAvailable().filter(
            (name) => SearchProviderRegistry.get(name)?.supportsFindSimilar,
          )
        : SearchProviderRegistry.getAvailable();
      return {
        success: false,
        code: "NOT_CONFIGURED",
        error: `no ${needsFindSimilar ? "findSimilar-capable " : ""}search provider is configured. Set an API key for one of: ${known.join(", ")}`,
        attempts,
      };
    }

    for (const name of chain) {
      if (signal?.aborted) {
        return aborted();
      }
      const descriptor = SearchProviderRegistry.get(name);
      if (!descriptor) {
        fail(name, "UNKNOWN_PROVIDER", `unknown search provider "${name}"`);
        continue;
      }
      if (needsFindSimilar && !descriptor.supportsFindSimilar) {
        fail(name, "UNSUPPORTED", `[${name}] does not support findSimilar`);
        continue;
      }
      if (!SearchProviderRegistry.isConfigured(name, optionsFor(name))) {
        fail(
          name,
          "NOT_CONFIGURED",
          `[${name}] no API key${descriptor.envVar ? ` (set ${descriptor.envVar})` : ""}`,
        );
        continue;
      }
      try {
        const provider = await instanceFor(name);
        // The factory may have loaded while the caller cancelled.
        if (signal?.aborted) {
          return aborted();
        }
        const response = await call(provider);
        attempts.push({ provider: name, ok: true });
        return { success: true, ...response, attempts };
      } catch (error) {
        // A cancelled call is not a provider failure: stop, do not fall back.
        if (signal?.aborted) {
          fail(name, "ABORTED", `[${name}] search aborted`);
          return aborted();
        }
        const code: SearchErrorCode = isSearchProviderError(error)
          ? error.code
          : "NETWORK";
        fail(name, code, errorText(error));
        logger.debug(`[searchTools] ${name} failed (${code})`);
        // Malformed input (the schema already vetted the model's) fails the
        // same way everywhere; do not spend fallbacks on it.
        if (code === "INVALID_INPUT") {
          break;
        }
      }
    }
    const last = attempts[attempts.length - 1];
    // Report the first failure of a request that was actually sent: a keyless
    // or unsupported fallback after it says nothing about why the search failed.
    const sent = attempts.find(
      (attempt) =>
        attempt.code !== undefined && REQUEST_CODES.has(attempt.code),
    );
    return {
      success: false,
      code: (sent ?? last)?.code,
      error:
        attempts.length === 1
          ? (last?.error ?? "search failed")
          : `all search providers failed: ${attempts.map((a) => a.error).join("; ")}`,
      attempts,
    };
  };

  const webSearch: SearchToolDefinition = {
    name: "webSearch",
    description:
      'Search the web and return a ranked list of results (title, url, snippet, source, date). Use type "news" for recent news and "images" for images. region is an ISO 3166-1 alpha-2 country code and language an ISO 639-1 language code; omit both unless the request calls for a specific country or language.',
    inputSchema: WEB_SEARCH_SCHEMA,
    execute: async (rawInput: unknown, toolOptions?: unknown) => {
      const parsed = WEB_SEARCH_SCHEMA.safeParse(rawInput);
      if (!parsed.success) {
        return invalidInput(parsed.error.issues);
      }
      const input = parsed.data;
      const signal = abortSignalOf(toolOptions);
      try {
        return await run(false, signal, (provider) =>
          provider.search({
            ...input,
            num: clampNum(provider, input.type ?? "web", input.num),
            region: input.region ?? config.defaultRegion,
            language: input.language ?? config.defaultLanguage,
            includeRaw: config.includeRaw,
            signal,
          }),
        );
      } catch (error) {
        return { success: false, error: errorText(error), attempts: [] };
      }
    },
  };

  const findSimilar: SearchToolDefinition = {
    name: "findSimilar",
    description:
      "Find web pages similar to a given URL. Only some search providers support this.",
    inputSchema: FIND_SIMILAR_SCHEMA,
    execute: async (rawInput: unknown, toolOptions?: unknown) => {
      const parsed = FIND_SIMILAR_SCHEMA.safeParse(rawInput);
      if (!parsed.success) {
        return invalidInput(parsed.error.issues);
      }
      const input = parsed.data;
      const signal = abortSignalOf(toolOptions);
      try {
        return await run(true, signal, (provider) => {
          if (!provider.findSimilar) {
            throw new SearchProviderError(
              "UNSUPPORTED",
              "does not support findSimilar",
              { provider: provider.name },
            );
          }
          return provider.findSimilar({
            url: input.url,
            num: clampNum(provider, "web", input.num),
            includeRaw: config.includeRaw,
            signal,
          });
        });
      } catch (error) {
        return { success: false, error: errorText(error), attempts: [] };
      }
    },
  };

  // Offer findSimilar only when a named provider or fallback supports it, or,
  // with none named, a capable provider has a key.
  const findSimilarReachable = chainFor(true).some(
    (name) => SearchProviderRegistry.get(name)?.supportsFindSimilar === true,
  );

  return findSimilarReachable ? { webSearch, findSimilar } : { webSearch };
}
