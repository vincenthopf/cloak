import crypto from "node:crypto";
import path from "node:path";
import { BrowserHost } from "./browser-host.ts";
import { publicUrl, type Config } from "./config.ts";
import { ServiceError } from "./errors.ts";
import { applyIdentityScript, contextOptionsForIdentity, Profiles, resolveIdentity } from "./identity.ts";
import { availableMemoryMb } from "./memory.ts";
import { applyHumanBehavior, DomainPacer } from "./pacer.ts";
import type { CreateSessionBody } from "./protocol.ts";
import type { Recordings } from "./recordings.ts";
import { Session } from "./session.ts";

export class Sessions {
  private readonly sessions = new Map<string, Session>();
  private readonly browser: BrowserHost;
  private readonly profiles: Profiles;
  private admission: Promise<void> = Promise.resolve();
  private reserved = 0;
  private reaperTimer: NodeJS.Timeout | undefined;
  private readonly config: Config;
  private readonly recordings: Recordings;

  constructor(config: Config, recordings: Recordings) {
    this.config = config;
    this.recordings = recordings;
    this.profiles = new Profiles(config.profilesDir);
    this.browser = new BrowserHost(
      {
        kind: config.browser.engine,
        binaryPath: config.browser.binaryPath,
        headless: config.browser.headless,
        timezone: config.sessions.defaultTimezone,
        locale: config.sessions.defaultLocale,
        tag: config.browser.processTag,
        recycleAfter: config.browser.recycleAfterSessions,
      },
      (reason) => {
        for (const session of this.running()) void session.fail(reason);
      },
    );
  }

  get browserStatus() {
    return this.browser.status;
  }

  listProfiles(): string[] {
    return this.profiles.list();
  }

  startReaper(): number {
    const reaped = this.browser.reapOrphans();
    const idleMs = this.config.sessions.idleTimeoutSeconds * 1000;
    if (idleMs > 0 && this.reaperTimer === undefined) {
      this.reaperTimer = setInterval(() => {
        void this.reapIdle(idleMs);
      }, Math.min(60_000, Math.max(5_000, Math.floor(idleMs / 4))));
      this.reaperTimer.unref();
    }
    return reaped;
  }

  running(): Session[] {
    return [...this.sessions.values()].filter((session) => session.state === "running");
  }

  openPages(): number {
    return this.running().reduce((total, session) => total + session.openPages, 0);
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
    this.admission = job.then(
      () => undefined,
      (error: unknown) => {
        if (!(error instanceof ServiceError)) {
          console.error(`session create failed: ${error instanceof Error ? error.message : String(error)}`);
        }
      },
    );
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
    if (this.reaperTimer !== undefined) {
      clearInterval(this.reaperTimer);
      this.reaperTimer = undefined;
    }
    for (const session of this.running()) await session.stop();
    await this.browser.close();
    this.browser.reapOrphans();
  }

  private async reapIdle(idleMs: number): Promise<void> {
    const now = Date.now();
    for (const session of this.running()) {
      if (!session.isIdle(idleMs, now)) continue;
      console.error(`reaping idle session ${session.id}`);
      await this.stop(session.id).catch((error: unknown) => {
        console.error(`idle reap failed for ${session.id}: ${error instanceof Error ? error.message : String(error)}`);
      });
    }
  }

  private blocker(): string | undefined {
    const running = this.running().length + this.reserved;
    if (running >= this.config.sessions.max) return `${running} of ${this.config.sessions.max} sessions are running (sessions.max)`;
    const pages = this.openPages() + this.reserved;
    if (pages >= this.config.sessions.maxPages) return `${pages} of ${this.config.sessions.maxPages} pages are open (sessions.maxPages)`;
    const available = availableMemoryMb();
    const floor = this.config.sessions.minAvailableMemoryMb;
    if (available < floor) return `available memory is ${available} MB, below the ${floor} MB floor (sessions.minAvailableMemoryMb)`;
    return undefined;
  }

  private async admitAndOpen(body: CreateSessionBody, status: (message: string) => void): Promise<Session> {
    if (body.profile !== undefined) {
      const holder = this.running().find((session) => session.profile === body.profile);
      if (holder !== undefined) {
        throw new ServiceError(409, "profile_in_use", `profile ${body.profile} is already open in session ${holder.id}`);
      }
    }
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
    const identityName = body.identity ?? this.config.sessions.defaultIdentity;
    const identity = resolveIdentity(identityName, {
      ...(body.viewport === undefined ? {} : { viewport: body.viewport }),
      locale: body.locale ?? this.config.sessions.defaultLocale,
      timezoneId: body.timezone ?? this.config.sessions.defaultTimezone,
    });
    const record = body.record ?? true;
    const profile = body.profile ?? null;
    const human = body.human ?? this.config.sessions.defaultHuman;
    const paceMs = body.paceMs ?? this.config.sessions.defaultPaceMs;
    const engine = await this.browser.acquire();
    try {
      const dir = this.recordings.dir(id);
      const storageState = profile === null ? undefined : this.profiles.existingFile(profile);
      const context = await engine.browser.newContext({
        ...contextOptionsForIdentity(identity, engine.supportsMobile),
        acceptDownloads: true,
        ...(storageState === undefined ? {} : { storageState }),
        ...(record ? { recordVideo: { dir: path.join(dir, "videos") } } : {}),
      });
      await applyIdentityScript(context, identity);
      applyHumanBehavior(context, human, engine.kind);
      if (record) await context.tracing.start({ screenshots: true, snapshots: true, title: id });
      const session = await Session.open({
        id,
        context,
        engine: engine.kind,
        screencast: engine.screencast,
        browserVersion: engine.browser.version(),
        viewport: identity.viewport,
        identity: identity.name,
        profile,
        human,
        paceMs,
        record,
        recordings: this.recordings,
        profiles: this.profiles,
        limits: {
          runTimeoutMs: this.config.run.timeoutSeconds * 1000,
          outputBytes: this.config.run.outputBytes,
          takeoverWaitMs: this.config.run.takeoverWaitSeconds * 1000,
          snapshotChars: this.config.snapshot.maxChars,
          textChars: this.config.snapshot.textChars,
        },
        liveUrl: `${publicUrl(this.config)}/#/sessions/${id}`,
        canOpenPage: () => this.openPages() <= this.config.sessions.maxPages,
      });
      if (paceMs > 0) {
        const pacer = new DomainPacer(paceMs);
        await pacer.attach(context, (host, delayMs) => session.notePacing(host, delayMs));
      }
      this.sessions.set(id, session);
      return session;
    } catch (error) {
      await this.browser.release();
      throw error;
    }
  }
}
