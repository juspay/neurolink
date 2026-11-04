/**
 * Browser provider registry. The built-in factories load their provider with
 * a dynamic import so nothing browser-related is evaluated until a caller
 * opens one; `registerBrowserProvider` adds a backend of the caller's own.
 */

import type {
  BrowserBuiltinProviderName,
  BrowserCdpConfig,
  BrowserPlaywrightLocalConfig,
  BrowserProvider,
  BrowserProviderConfig,
  BrowserProviderFactory,
} from "../types/index.js";

function isLocalConfig(
  config: BrowserProviderConfig,
): config is BrowserPlaywrightLocalConfig {
  return config.name === "playwright-local";
}

function isCdpConfig(
  config: BrowserProviderConfig,
): config is BrowserCdpConfig {
  return (
    config.name === "cdp" &&
    "wsEndpoint" in config &&
    typeof config.wsEndpoint === "string" &&
    config.wsEndpoint.length > 0
  );
}

const CDP_NEEDS_ENDPOINT =
  'The cdp browser provider needs a config: { name: "cdp", wsEndpoint }';

const builtinFactories: Record<
  BrowserBuiltinProviderName,
  BrowserProviderFactory
> = {
  "playwright-local": async (config) => {
    const { PlaywrightLocalBrowserProvider } =
      await import("./providers/playwrightLocalProvider.js");
    return new PlaywrightLocalBrowserProvider(
      isLocalConfig(config) ? config : { name: "playwright-local" },
    );
  },
  cdp: async (config) => {
    if (!isCdpConfig(config)) {
      throw new Error(CDP_NEEDS_ENDPOINT);
    }
    const { CdpBrowserProvider } = await import("./providers/cdpProvider.js");
    return new CdpBrowserProvider(config);
  },
};

const BUILTIN_NAMES = Object.keys(builtinFactories);

/** Providers added with `registerBrowserProvider`, by name. */
const customFactories = new Map<string, BrowserProviderFactory>();

function isBuiltin(name: string): name is BrowserBuiltinProviderName {
  return BUILTIN_NAMES.includes(name);
}

/**
 * Register a browser provider under `name` for
 * `createBrowserTools({ provider: name })`. Throws on a built-in name;
 * registering a custom name again replaces its factory.
 */
export function registerBrowserProvider(
  name: string,
  factory: BrowserProviderFactory,
): void {
  if (typeof name !== "string" || !name.trim()) {
    throw new Error("A browser provider needs a non-empty name");
  }
  if (isBuiltin(name)) {
    throw new Error(
      `"${name}" is a built-in browser provider and cannot be replaced; register under another name`,
    );
  }
  if (typeof factory !== "function") {
    throw new Error(`The browser provider "${name}" needs a factory function`);
  }
  customFactories.set(name, factory);
}

/** Remove a provider added with `registerBrowserProvider`. */
export function unregisterBrowserProvider(name: string): boolean {
  return customFactories.delete(name);
}

/** Names of the registered browser providers, built-in ones first. */
export function listBrowserProviders(): string[] {
  return [...BUILTIN_NAMES, ...customFactories.keys()];
}

function unknownProvider(name: string): Error {
  return new Error(
    `Unknown browser provider "${name}". Known: ${listBrowserProviders().join(", ")}. ` +
      "Add one with registerBrowserProvider(name, factory).",
  );
}

/** Normalise a provider name or config into a config. */
export function resolveBrowserProviderConfig(
  provider: string | BrowserProviderConfig | undefined,
): BrowserProviderConfig {
  if (provider === undefined) {
    return { name: "playwright-local" };
  }
  const config = typeof provider === "string" ? { name: provider } : provider;
  if (!isBuiltin(config.name) && !customFactories.has(config.name)) {
    throw unknownProvider(String(config.name));
  }
  if (config.name === "cdp" && !isCdpConfig(config)) {
    throw new Error(CDP_NEEDS_ENDPOINT);
  }
  return config;
}

/** Create a browser provider by name or config. */
export async function createBrowserProvider(
  provider: string | BrowserProviderConfig,
): Promise<BrowserProvider> {
  const config = resolveBrowserProviderConfig(provider);
  const factory = isBuiltin(config.name)
    ? builtinFactories[config.name]
    : customFactories.get(config.name);
  if (!factory) {
    throw unknownProvider(config.name);
  }
  return factory(config);
}
