import { chromium, Page } from "playwright";
import { env } from "../config/env.js";
import { SystemRecord } from "../types/domain.js";

const BROWSER_LAUNCH_TIMEOUT_MS = 8000;
const PAGE_GOTO_TIMEOUT_MS = 20000;
const NAVIGATION_CAPTURE_VIEWPORT = { width: 1920, height: 1080 };

export interface BrowserSession {
  page: Page;
  close: () => Promise<void>;
}

export class BrowserRunner {
  async open(system: SystemRecord): Promise<BrowserSession> {
    const browser = await this.launchBrowser();
    const context = await browser.newContext({ viewport: NAVIGATION_CAPTURE_VIEWPORT });
    const page = await context.newPage();
    await page.goto(system.loginUrl || system.baseUrl, {
      waitUntil: "domcontentloaded",
      timeout: PAGE_GOTO_TIMEOUT_MS
    });
    return {
      page,
      close: async () => {
        await context.close();
        await browser.close();
      }
    };
  }

  private async launchBrowser() {
    const configuredChannel = env.PLAYWRIGHT_BROWSER_CHANNEL;
    if (configuredChannel) {
      return this.withLaunchTimeout(() =>
        chromium.launch({
          headless: env.PLAYWRIGHT_HEADLESS,
          channel: configuredChannel
        })
      );
    }

    try {
      return await this.withLaunchTimeout(() => chromium.launch({ headless: env.PLAYWRIGHT_HEADLESS }));
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (!message.includes("Executable doesn't exist") && !message.includes("timed out")) {
        throw error;
      }
      return this.withLaunchTimeout(() =>
        chromium.launch({
          headless: env.PLAYWRIGHT_HEADLESS,
          channel: "chrome"
        })
      );
    }
  }

  private async withLaunchTimeout<T>(launch: () => Promise<T>): Promise<T> {
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("browser launch timed out")), BROWSER_LAUNCH_TIMEOUT_MS);
    });

    try {
      return await Promise.race([launch(), timeout]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
}
