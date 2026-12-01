import { patchContext, resolveConfig } from "cloakbrowser/human";
import type { BrowserContext } from "playwright-core";
import type { EngineKind, HumanMode } from "./protocol.ts";

export function applyHumanBehavior(context: BrowserContext, mode: HumanMode, engine: EngineKind): void {
  if (mode === "off" || engine !== "cloakbrowser") return;
  patchContext(context, resolveConfig(mode));
}

export class DomainPacer {
  private readonly minIntervalMs: number;
  private readonly nextAllowed = new Map<string, number>();

  constructor(minIntervalMs: number) {
    this.minIntervalMs = minIntervalMs;
  }

  async wait(url: string): Promise<number> {
    if (this.minIntervalMs <= 0) return 0;
    const host = URL.parse(url)?.hostname;
    if (host === undefined || host === "") return 0;
    const now = Date.now();
    const target = this.nextAllowed.get(host) ?? now;
    const delay = Math.max(0, target - now);
    const jitterFactor = 0.85 + Math.random() * 0.35;
    const step = Math.round(this.minIntervalMs * jitterFactor);
    this.nextAllowed.set(host, Math.max(now, target) + step);
    if (delay > 0) await new Promise((resolve) => setTimeout(resolve, delay));
    return delay;
  }

  async attach(context: BrowserContext, onDelay?: (host: string, delayMs: number) => void): Promise<void> {
    if (this.minIntervalMs <= 0) return;
    await context.route("**/*", async (route) => {
      const request = route.request();
      if (request.isNavigationRequest() && request.resourceType() === "document") {
        const url = request.url();
        const delayMs = await this.wait(url);
        const host = URL.parse(url)?.hostname;
        if (delayMs > 0 && host !== undefined && host !== "") onDelay?.(host, delayMs);
      }
      try {
        await route.continue();
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (!message.includes("Target page, context or browser has been closed") && !message.includes("Route is already handled")) {
          throw error;
        }
      }
    });
  }
}
