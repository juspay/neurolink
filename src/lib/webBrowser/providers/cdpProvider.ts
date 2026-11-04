/**
 * `cdp`: attaches to a browser that is already running and exposes a
 * DevTools websocket. Closing the provider disconnects and closes the
 * contexts it created; it never kills a browser it did not start.
 */

import type {
  BrowserCdpConfig,
  BrowserProvider,
  BrowserProviderSession,
  BrowserPwBrowser,
} from "../../types/index.js";
import { logger } from "../../utils/logger.js";
import { loadChromium } from "../playwrightLoader.js";
import { openContextSession } from "./sessionFactory.js";

/** Connect Playwright to a CDP endpoint, with a readable error. */
export async function connectCdp(
  wsEndpoint: string,
  headers?: Record<string, string>,
): Promise<BrowserPwBrowser> {
  const chromium = await loadChromium();
  try {
    const browser = await chromium.connectOverCDP(wsEndpoint, {
      timeout: 30_000,
      ...(headers ? { headers } : {}),
    });
    if (logger.shouldLog("debug")) {
      logger.debug("[browser] connected over CDP", {
        version: browser.version(),
      });
    }
    return browser;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(
      `Could not connect to the browser's DevTools endpoint: ${message.split("\n")[0]}`,
      { cause: error },
    );
  }
}

export class CdpBrowserProvider implements BrowserProvider {
  readonly name = "cdp" as const;
  private browser: Promise<BrowserPwBrowser> | undefined;

  constructor(private readonly config: BrowserCdpConfig) {
    if (!config.wsEndpoint) {
      throw new Error("The cdp browser provider needs `wsEndpoint`.");
    }
  }

  private getBrowser(): Promise<BrowserPwBrowser> {
    if (!this.browser) {
      this.browser = connectCdp(
        this.config.wsEndpoint,
        this.config.headers,
      ).catch((error: unknown) => {
        this.browser = undefined;
        throw error;
      });
    }
    return this.browser;
  }

  async createSession(): Promise<BrowserProviderSession> {
    let browser = await this.getBrowser();
    if (!browser.isConnected()) {
      this.browser = undefined;
      browser = await this.getBrowser();
    }
    return openContextSession(browser, this.config);
  }

  /**
   * Disconnect once no session is left, so an idle toolkit does not keep
   * the process alive; the next session reconnects.
   */
  onIdle(): Promise<void> {
    return this.close();
  }

  async close(): Promise<void> {
    const pending = this.browser;
    this.browser = undefined;
    if (pending) {
      await pending.then((b) => b.close()).catch(() => {});
    }
  }
}
