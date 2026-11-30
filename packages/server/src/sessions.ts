import crypto from "node:crypto";
import path from "node:path";
import { BrowserHost } from "./browser-host.ts";
import { publicUrl, type Config, type Viewport } from "./config.ts";
import { ServiceError } from "./errors.ts";
import { availableMemoryMb } from "./memory.ts";
import type { CreateSessionBody } from "./protocol.ts";
import type { Recordings } from "./recordings.ts";
import { Session } from "./session.ts";
import type { VaultService } from "./vault.ts";

export class Sessions {
  private readonly sessions = new Map<string, Session>();
  private readonly browser: BrowserHost;
  private admission: Promise<unknown> = Promise.resolve();
  private reserved = 0;

  private readonly config: Config;
  private readonly recordings: Recordings;
  private readonly vault: VaultService;

  constructor(config: Config, recordings: Recordings, vault: VaultService) {
    this.config = config;
    this.recordings = recordings;
    this.vault = vault;
    this.browser = new BrowserHost(
      { binaryPath: config.browser.binaryPath, headless: config.browser.headless, recycleAfter: config.browser.recycleAfterSessions },
      (reason) => {
        for (const session of this.running()) void session.fail(reason);
      },
    );
  }

  get browserStatus() {
    return this.browser.status;
  }

  running(): Session[] {
    return [...this.sessions.values()].filter((session) => session.state === "running");
  }

  list(): Session[] {
    return [...this.sessions.values()].sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
  }

  find(id: string): Session | undefined {
    return this.sessions.get(id);
  }

  get(id: string): Session {
    const session = this.sessions.get(id);
    if (session === undefined) throw new ServiceError(404, "session_not_found", `no session ${id}`);
    return session;
  }

  create(body: CreateSessionBody, status: (message: string) => void): Promise<Session> {
    const job = this.admission.then(() => this.admitAndOpen(body, status));
    this.admission = job.catch(() => undefined);
    return job;
  }

  async stop(id: string): Promise<{ session: Session; changed: boolean }> {
    const session = this.get(id);
    if (session.state !== "running") return { session, changed: false };
    await session.stop();
    await this.browser.release();
    return { session, changed: true };
  }

  async delete(id: string): Promise<{ id: string; bytes: number; dir: string }> {
    const known = this.sessions.get(id);
    const manifest = this.recordings.read(id);
    if (known === undefined && manifest === undefined) throw new ServiceError(404, "session_not_found", `no session or recording ${id}`);
    if (known?.state === "running") await this.stop(id);
    const bytes = this.recordings.size(id);
    this.recordings.remove(id);
    this.sessions.delete(id);
    return { id, bytes, dir: this.recordings.dir(id) };
  }

  preview(id: string): { id: string; bytes: number; dir: string; running: boolean } {
    const known = this.sessions.get(id);
    if (known === undefined && this.recordings.read(id) === undefined) throw new ServiceError(404, "session_not_found", `no session or recording ${id}`);
    return { id, bytes: this.recordings.size(id), dir: this.recordings.dir(id), running: known?.state === "running" };
  }

  async shutdown(): Promise<void> {
    for (const session of this.running()) await session.stop();
    await this.browser.close();
  }

  private blocker(): string | undefined {
    const running = this.running().length + this.reserved;
    if (running >= this.config.sessions.max) return `${running} of ${this.config.sessions.max} sessions are running (sessions.max)`;
    const available = availableMemoryMb();
    const floor = this.config.sessions.minAvailableMemoryMb;
    if (available < floor) return `available memory is ${available} MB, below the ${floor} MB floor (sessions.minAvailableMemoryMb)`;
    return undefined;
  }

  private async admitAndOpen(body: CreateSessionBody, status: (message: string) => void): Promise<Session> {
    const waitMs = this.config.sessions.admissionWaitSeconds * 1000;
    const deadline = Date.now() + waitMs;
    let reason = this.blocker();
    if (reason !== undefined && waitMs > 0) status(`queued: ${reason}`);
    while (reason !== undefined && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 500));
      reason = this.blocker();
    }
    if (reason !== undefined) {
      throw new ServiceError(503, "capacity", `session refused${waitMs > 0 ? ` after waiting ${waitMs / 1000} s` : ""}: ${reason}`);
    }
    this.reserved += 1;
    try {
      return await this.open(body);
    } finally {
      this.reserved -= 1;
    }
  }

  private async open(body: CreateSessionBody): Promise<Session> {
    const id = `s_${crypto.randomBytes(5).toString("hex")}`;
    const viewport: Viewport = body.viewport ?? this.config.sessions.defaultViewport;
    const record = body.record ?? true;
    const browser = await this.browser.acquire();
    try {
      const dir = this.recordings.dir(id);
      const context = await browser.newContext({
        viewport,
        acceptDownloads: true,
        ...(record ? { recordVideo: { dir: path.join(dir, "videos") } } : {}),
      });
      if (record) await context.tracing.start({ screenshots: true, snapshots: true, title: id });
      const session = await Session.open({
        id,
        context,
        browserVersion: browser.version(),
        viewport,
        record,
        recordings: this.recordings,
        limits: {
          runTimeoutMs: this.config.run.timeoutSeconds * 1000,
          outputBytes: this.config.run.outputBytes,
          takeoverWaitMs: this.config.run.takeoverWaitSeconds * 1000,
          snapshotChars: this.config.snapshot.maxChars,
          textChars: this.config.snapshot.textChars,
        },
        liveUrl: `${publicUrl(this.config)}/#/sessions/${id}`,
        vault: this.vault,
        vaultUrl: `${publicUrl(this.config)}/#/vault`,
      });
      this.sessions.set(id, session);
      return session;
    } catch (error) {
      await this.browser.release();
      throw error;
    }
  }
}
