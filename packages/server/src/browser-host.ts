import { launch } from "cloakbrowser";
import type { Browser } from "playwright-core";

export type BrowserHostOptions = { binaryPath: string | undefined; headless: boolean; recycleAfter: number };

export class BrowserHost {
  private browser: Browser | undefined;
  private launching: Promise<Browser> | undefined;
  private served = 0;
  private active = 0;
  private closing = false;

  private readonly options: BrowserHostOptions;
  private readonly onCrash: (reason: string) => void;

  constructor(options: BrowserHostOptions, onCrash: (reason: string) => void) {
    this.options = options;
    this.onCrash = onCrash;
    if (options.binaryPath !== undefined) process.env.CLOAKBROWSER_BINARY_PATH = options.binaryPath;
  }

  get status(): { running: boolean; version: string | null; sessionsServed: number; recycleAfter: number } {
    return {
      running: this.browser?.isConnected() === true,
      version: this.browser?.version() ?? null,
      sessionsServed: this.served,
      recycleAfter: this.options.recycleAfter,
    };
  }

  async acquire(): Promise<Browser> {
    const browser = this.browser ?? (await this.start());
    this.served += 1;
    this.active += 1;
    return browser;
  }

  async release(): Promise<void> {
    this.active -= 1;
    if (this.active === 0 && this.served >= this.options.recycleAfter) await this.close();
  }

  async close(): Promise<void> {
    const browser = this.browser;
    if (browser === undefined) return;
    this.closing = true;
    this.browser = undefined;
    this.served = 0;
    await browser.close();
    this.closing = false;
  }

  private start(): Promise<Browser> {
    this.launching ??= this.launchBrowser().finally(() => {
      this.launching = undefined;
    });
    return this.launching;
  }

  private async launchBrowser(): Promise<Browser> {
    const browser = await launch({
      headless: this.options.headless,
      launchOptions: { handleSIGINT: false, handleSIGTERM: false, handleSIGHUP: false },
    });
    this.browser = browser;
    browser.on("disconnected", () => {
      if (this.closing || this.browser !== browser) return;
      this.browser = undefined;
      this.served = 0;
      this.active = 0;
      this.onCrash("the browser process exited unexpectedly");
    });
    return browser;
  }
}
