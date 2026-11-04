import type {
  BrowserProviderCommonConfig,
  BrowserProviderSession,
  BrowserPwBrowser,
} from "../../types/index.js";

const DEFAULT_VIEWPORT = { width: 1280, height: 800 };

/**
 * Open an isolated context + page on a connected browser. Service workers
 * are blocked: their requests bypass the request guard.
 */
export async function openContextSession(
  browser: BrowserPwBrowser,
  config: BrowserProviderCommonConfig,
): Promise<BrowserProviderSession> {
  const context = await browser.newContext({
    viewport: config.viewport ?? DEFAULT_VIEWPORT,
    serviceWorkers: "block",
    ...(config.userAgent ? { userAgent: config.userAgent } : {}),
  });
  try {
    const page = await context.newPage();
    return {
      page,
      context,
      close: async () => {
        await context.close().catch(() => {});
      },
    };
  } catch (error) {
    await context.close().catch(() => {});
    throw error;
  }
}
