/**
 * `playwright-local`: launches one Chromium per provider on first use and
 * hands out an isolated context per session.
 */

import type {
  BrowserPlaywrightLocalConfig,
  BrowserProvider,
  BrowserProviderSession,
  BrowserPwBrowser,
} from "../../types/index.js";
import { logger } from "../../utils/logger.js";
import { describeLaunchError, loadChromium } from "../playwrightLoader.js";
import { openContextSession } from "./sessionFactory.js";

export class PlaywrightLocalBrowserProvider implements BrowserProvider {
  readonly name = "playwright-local" as const;
  private browser: Promise<BrowserPwBrowser> | undefined;

  constructor(private readonly config: BrowserPlaywrightLocalConfig) {}

  private getBrowser(): Promise<BrowserPwBrowser> {
    if (!this.browser) {
      this.browser = this.launch().catch((error: unknown) => {
        this.browser = undefined;
        throw error;
      });
    }
    return this.browser;
  }

  private async launch(): Promise<BrowserPwBrowser> {
    const chromium = await loadChromium();
    let browser: BrowserPwBrowser;
    try {
      browser = await chromium.launch({
        headless: this.config.headless ?? true,
        ...(this.config.executablePath
          ? { executablePath: this.config.executablePath }
          : {}),
        ...(this.config.channel ? { channel: this.config.channel } : {}),
        ...(this.config.launchArgs ? { args: this.config.launchArgs } : {}),
      });
    } catch (error) {
      throw new Error(describeLaunchError(error), { cause: error });
    }
    if (logger.shouldLog("debug")) {
      logger.debug("[browser] launched local Chromium", {
        version: browser.version(),
      });
    }
    return browser;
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
   * Quit the browser once no session is left, so an idle toolkit does not keep
   * the process alive; the next session launches a new one.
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
