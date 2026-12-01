import { launchEngine, reapOrphanBrowsers, type EngineSpec, type LaunchedEngine } from "./engine.ts";
import type { EngineKind } from "./protocol.ts";

type BrowserHostOptions = EngineSpec & { recycleAfter: number };

type HostState =
  | { status: "idle" }
  | { status: "starting"; promise: Promise<LaunchedEngine> }
  | { status: "running"; engine: LaunchedEngine; served: number; active: number }
  | { status: "closing"; promise: Promise<void> };

type BrowserHostStatus = {
  engine: EngineKind;
  running: boolean;
  version: string | null;
  pid: number | null;
  sessionsServed: number;
  recycleAfter: number;
};

function closeWithTimeout(engine: LaunchedEngine, timeoutMs: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      if (engine.pid !== null) {
        try {
          process.kill(engine.pid, "SIGKILL");
        } catch (error) {
          const code = (error as NodeJS.ErrnoException).code;
          if (code !== "ESRCH") console.error(`force-kill browser pid ${engine.pid} failed: ${code ?? String(error)}`);
        }
      }
      resolve();
    }, timeoutMs);
    engine.browser.close().then(
      () => {
        clearTimeout(timer);
        resolve();
      },
      (error: unknown) => {
        clearTimeout(timer);
        console.error(`browser close failed: ${error instanceof Error ? error.message : String(error)}`);
        resolve();
      },
    );
  });
}

export class BrowserHost {
  private state: HostState = { status: "idle" };
  private readonly options: BrowserHostOptions;
  private readonly onCrash: (reason: string) => void;

  constructor(options: BrowserHostOptions, onCrash: (reason: string) => void) {
    this.options = options;
    this.onCrash = onCrash;
  }

  get status(): BrowserHostStatus {
    if (this.state.status === "running") {
      return {
        engine: this.state.engine.kind,
        running: this.state.engine.browser.isConnected(),
        version: this.state.engine.browser.version(),
        pid: this.state.engine.pid,
        sessionsServed: this.state.served,
        recycleAfter: this.options.recycleAfter,
      };
    }
    return {
      engine: this.options.kind,
      running: false,
      version: null,
      pid: null,
      sessionsServed: 0,
      recycleAfter: this.options.recycleAfter,
    };
  }

  reapOrphans(): number {
    const livePid = this.state.status === "running" ? this.state.engine.pid : null;
    return reapOrphanBrowsers(this.options.tag, livePid);
  }

  async acquire(): Promise<LaunchedEngine> {
    if (this.state.status === "closing") await this.state.promise;
    if (this.state.status === "idle") {
      const promise = this.start();
      this.state = { status: "starting", promise };
      await promise;
    } else if (this.state.status === "starting") {
      await this.state.promise;
    }
    if (this.state.status !== "running") throw new Error("browser host failed to reach running state");
    this.state.served += 1;
    this.state.active += 1;
    return this.state.engine;
  }

  async release(): Promise<void> {
    if (this.state.status !== "running") return;
    this.state.active = Math.max(0, this.state.active - 1);
    if (this.state.active === 0 && this.state.served >= this.options.recycleAfter) {
      await this.close();
    }
  }

  async close(): Promise<void> {
    if (this.state.status === "closing") {
      await this.state.promise;
      return;
    }
    if (this.state.status === "starting") {
      try {
        await this.state.promise;
      } catch (error) {
        console.error(`browser start aborted during close: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    if (this.state.status !== "running") return;
    const engine = this.state.engine;
    const promise = closeWithTimeout(engine, 5000).finally(() => {
      this.state = { status: "idle" };
    });
    this.state = { status: "closing", promise };
    await promise;
  }

  private async start(): Promise<LaunchedEngine> {
    try {
      const engine = await launchEngine(this.options);
      this.state = { status: "running", engine, served: 0, active: 0 };
      engine.browser.on("disconnected", () => {
        if (this.state.status !== "running" || this.state.engine !== engine) return;
        this.state = { status: "idle" };
        this.onCrash("the browser process exited unexpectedly");
      });
      return engine;
    } catch (error) {
      this.state = { status: "idle" };
      throw error;
    }
  }
}
