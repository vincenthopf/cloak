import { EventEmitter } from "node:events";
import fs from "node:fs";
import path from "node:path";
import type { BrowserContext, Dialog, Download, Page, Video } from "playwright-core";
import type { Viewport } from "./config.ts";
import { ServiceError } from "./errors.ts";
import type { Profiles } from "./identity.ts";
import type { EngineKind, HumanMode, IdentityName, LiveClientMessage, LogEntry, Manifest, SessionRecord } from "./protocol.ts";
import type { Recordings } from "./recordings.ts";
import { createSandbox, execute, Output, type Sandbox } from "./runner.ts";
import { snapshotOptionsSchema, Snapshotter } from "./snapshot.ts";

type SessionLimits = {
  runTimeoutMs: number;
  outputBytes: number;
  takeoverWaitMs: number;
  snapshotChars: number;
  textChars: number;
};

type SessionInit = {
  id: string;
  context: BrowserContext;
  engine: EngineKind;
  screencast: "cdp" | "screenshot";
  browserVersion: string;
  viewport: Viewport;
  identity: IdentityName;
  profile: string | null;
  human: HumanMode;
  paceMs: number;
  record: boolean;
  recordings: Recordings;
  profiles: Profiles;
  limits: SessionLimits;
  liveUrl: string;
  canOpenPage: () => boolean;
};

type RunOutcome = { ok: boolean; output: string; error: string | null; durationMs: number };

type SessionEvents = { log: [LogEntry]; changed: []; page: [Page] };

const logLimit = 300;

export class Session extends EventEmitter<SessionEvents> {
  readonly id: string;
  readonly context: BrowserContext;
  readonly engine: EngineKind;
  readonly screencast: "cdp" | "screenshot";
  readonly viewport: Viewport;
  readonly identity: IdentityName;
  readonly profile: string | null;
  readonly human: HumanMode;
  readonly paceMs: number;
  readonly record: boolean;
  readonly createdAt = new Date();
  state: "running" | "stopped" | "failed" = "running";
  page: Page;
  private lastActivity = Date.now();
  private activeRuns = 0;
  private stopping: Promise<void> | undefined;
  private stoppedAt: Date | undefined;
  private failure: string | undefined;
  private title = "";
  private control: { holder: string; since: Date } | undefined;
  private handbackWaiters: Array<() => void> = [];
  private pending: string[] = [];
  private late: string[] = [];
  private entries: LogEntry[] = [];
  private urls: string[] = [];
  private videos: Video[] = [];
  private queue: Promise<void> = Promise.resolve();
  private inputQueue: Promise<void> = Promise.resolve();
  private readonly sandbox: Sandbox;
  private readonly snapshotter: Snapshotter;
  private readonly manifestBase: Omit<Manifest, "endedAt" | "outcome" | "urls" | "files">;
  private readonly recordings: Recordings;
  private readonly profiles: Profiles;
  private readonly limits: SessionLimits;
  private readonly liveUrl: string;
  private readonly canOpenPage: () => boolean;

  private constructor(init: SessionInit, page: Page) {
    super();
    this.recordings = init.recordings;
    this.profiles = init.profiles;
    this.limits = init.limits;
    this.liveUrl = init.liveUrl;
    this.canOpenPage = init.canOpenPage;
    this.id = init.id;
    this.context = init.context;
    this.engine = init.engine;
    this.screencast = init.screencast;
    this.viewport = init.viewport;
    this.identity = init.identity;
    this.profile = init.profile;
    this.human = init.human;
    this.paceMs = init.paceMs;
    this.record = init.record;
    this.page = page;
    this.snapshotter = new Snapshotter({ maxChars: init.limits.snapshotChars, textChars: init.limits.textChars });
    this.manifestBase = {
      version: 1,
      sessionId: init.id,
      engine: init.engine,
      browserVersion: init.browserVersion,
      identity: init.identity,
      profile: init.profile,
      viewport: init.viewport,
      record: init.record,
      startedAt: this.createdAt.toISOString(),
    };
    this.sandbox = createSandbox(
      `session ${init.id}`,
      { page, snapshot: (target: unknown, options: unknown) => this.snapshot(target, options) },
      () => this.context.pages(),
      (line) => this.late.push(line),
    );
  }

  static async open(init: SessionInit): Promise<Session> {
    const page = await init.context.newPage();
    const session = new Session(init, page);
    session.watchPage(page);
    init.context.on("page", (opened) => session.onNewPage(opened));
    fs.mkdirSync(session.downloadsDir, { recursive: true });
    session.writeManifest("recording");
    const tags = [
      init.identity,
      `${init.viewport.width}x${init.viewport.height}`,
      ...(init.profile === null ? [] : [`profile ${init.profile}`]),
      ...(init.human === "off" ? [] : [`human ${init.human}`]),
      ...(init.paceMs > 0 ? [`pace ${init.paceMs}ms`] : []),
      ...(init.record ? ["recording"] : []),
    ];
    session.log("state", `session started (${tags.join(", ")})`);
    return session;
  }

  get downloadsDir(): string {
    return path.join(this.recordings.dir(this.id), "downloads");
  }

  get history(): LogEntry[] {
    return [...this.entries];
  }

  get openPages(): number {
    return this.state === "running" ? this.context.pages().length : 0;
  }

  isIdle(timeoutMs: number, now = Date.now()): boolean {
    if (this.state !== "running" || this.stopping !== undefined) return false;
    if (this.activeRuns > 0 || this.control !== undefined) return false;
    return now - this.lastActivity >= timeoutMs;
  }

  notePacing(host: string, delayMs: number): void {
    this.log("event", `paced navigation to ${host} by ${delayMs} ms`);
  }

  toRecord(): SessionRecord {
    return {
      id: this.id,
      state: this.state,
      createdAt: this.createdAt.toISOString(),
      stoppedAt: this.stoppedAt?.toISOString() ?? null,
      viewport: this.viewport,
      identity: this.identity,
      profile: this.profile,
      human: this.human,
      paceMs: this.paceMs,
      engine: this.engine,
      record: this.record,
      url: this.state === "running" ? this.page.url() : (this.urls.at(-1) ?? ""),
      title: this.title,
      tabs: this.openPages,
      control: this.control === undefined ? null : { holder: this.control.holder, since: this.control.since.toISOString() },
      liveUrl: this.liveUrl,
      failure: this.failure ?? null,
    };
  }

  run(code: string, status: (message: string) => void): Promise<RunOutcome> {
    this.touch();
    const job = this.queue.then(() => this.runNow(code, status));
    this.queue = job.then(
      () => undefined,
      (error: unknown) => {
        if (!(error instanceof ServiceError)) {
          console.error(`session ${this.id} run failed: ${error instanceof Error ? error.message : String(error)}`);
        }
      },
    );
    return job;
  }

  takeControl(viewer: string): void {
    this.assertRunning();
    if (this.control !== undefined && this.control.holder !== viewer) {
      throw new ServiceError(409, "control_held", `another viewer has held control since ${this.control.since.toISOString()}`);
    }
    if (this.control !== undefined) return;
    this.touch();
    this.control = { holder: viewer, since: new Date() };
    this.log("control", "a human took control; agent runs wait for hand-back");
    this.emit("changed");
  }

  releaseControl(viewer: string): void {
    if (this.control?.holder !== viewer) return;
    this.touch();
    this.control = undefined;
    this.pending.push("[event] user took over and handed back; take a new snapshot");
    this.log("control", "control handed back to the agent");
    for (const resolve of this.handbackWaiters.splice(0)) resolve();
    this.emit("changed");
  }

  input(viewer: string, message: Exclude<LiveClientMessage, { type: "control" }>): Promise<void> {
    this.assertRunning();
    if (this.control?.holder !== viewer) throw new ServiceError(409, "not_in_control", "take over before sending input");
    this.touch();
    const job = this.inputQueue.then(() => this.dispatchInput(message));
    this.inputQueue = job.then(
      () => undefined,
      (error: unknown) => {
        if (this.state === "running") {
          console.error(`session ${this.id} input failed: ${error instanceof Error ? error.message : String(error)}`);
        }
      },
    );
    return job;
  }

  stop(): Promise<void> {
    this.stopping ??= this.finish("stopped", undefined);
    return this.stopping;
  }

  fail(reason: string): Promise<void> {
    this.stopping ??= this.finish("failed", reason);
    return this.stopping;
  }

  private touch(): void {
    this.lastActivity = Date.now();
  }

  private async finish(outcome: "stopped" | "failed", reason: string | undefined): Promise<void> {
    if (this.state !== "running") return;
    if (outcome === "stopped") {
      if (this.profile !== null) {
        try {
          await this.profiles.save(this.profile, this.context);
        } catch (error) {
          console.error(`session ${this.id} profile save failed: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
      if (this.record) await this.context.tracing.stop({ path: path.join(this.recordings.dir(this.id), "trace.zip") });
      await this.context.close();
    }
    this.state = outcome;
    this.failure = reason;
    this.stoppedAt = new Date();
    this.control = undefined;
    for (const resolve of this.handbackWaiters.splice(0)) resolve();
    await this.writeFinalManifest(outcome);
    this.log("state", reason === undefined ? "session stopped" : `session failed: ${reason}`);
    this.emit("changed");
  }

  private async writeFinalManifest(outcome: "stopped" | "failed"): Promise<void> {
    const dir = this.recordings.dir(this.id);
    const files: Manifest["files"] = [];
    for (const video of this.videos) {
      const file = await video.path();
      if (fs.existsSync(file)) files.push({ name: path.relative(dir, file), kind: "video", bytes: fs.statSync(file).size });
    }
    const trace = path.join(dir, "trace.zip");
    if (fs.existsSync(trace)) files.push({ name: "trace.zip", kind: "trace", bytes: fs.statSync(trace).size });
    for (const name of fs.readdirSync(this.downloadsDir)) {
      files.push({ name: path.join("downloads", name), kind: "download", bytes: fs.statSync(path.join(this.downloadsDir, name)).size });
    }
    this.recordings.write({ ...this.manifestBase, endedAt: new Date().toISOString(), outcome, urls: this.urls, files });
  }

  private writeManifest(outcome: Manifest["outcome"]): void {
    this.recordings.write({ ...this.manifestBase, endedAt: null, outcome, urls: this.urls, files: [] });
  }

  private assertRunning(): void {
    if (this.state !== "running" || this.stopping !== undefined) {
      throw new ServiceError(409, "session_not_running", `session ${this.id} is ${this.stopping !== undefined && this.state === "running" ? "stopping" : this.state}`);
    }
  }

  private async runNow(code: string, status: (message: string) => void): Promise<RunOutcome> {
    this.assertRunning();
    this.activeRuns += 1;
    try {
      if (this.control !== undefined) {
        status(`waiting: a human has held control in the web UI since ${this.control.since.toISOString()}`);
        await this.waitForHandback();
        this.assertRunning();
      }
      this.touch();
      const started = Date.now();
      const output = new Output(this.limits.outputBytes);
      for (const line of this.late.splice(0)) output.line(`[late output] ${line}`);
      for (const line of this.pending.splice(0)) output.line(line);
      this.log("run", "run started");
      const result = await execute(this.sandbox, code, output, this.limits.runTimeoutMs);
      this.adoptSandboxPage();
      for (const line of this.pending.splice(0)) output.line(line);
      const durationMs = Date.now() - started;
      this.log("run", `run ${result.ok ? "finished" : "failed"} in ${(durationMs / 1000).toFixed(1)} s${result.error === null ? "" : `: ${result.error.split("\n")[0] ?? ""}`}`);
      this.refreshTitle(this.page);
      this.touch();
      return { ok: result.ok, output: output.text(), error: result.error, durationMs };
    } finally {
      this.activeRuns -= 1;
    }
  }

  private waitForHandback(): Promise<void> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.handbackWaiters = this.handbackWaiters.filter((waiter) => waiter !== done);
        reject(new ServiceError(409, "control_held", `a human still holds control after ${this.limits.takeoverWaitMs / 1000} s; the run did not start`));
      }, this.limits.takeoverWaitMs);
      const done = () => {
        clearTimeout(timer);
        resolve();
      };
      this.handbackWaiters.push(done);
    });
  }

  private snapshot(target: unknown, options: unknown) {
    const page = this.context.pages().find((candidate) => candidate === target);
    if (page === undefined) throw new TypeError("snapshot(page, options) needs a tab of this session as its first argument");
    const parsed = snapshotOptionsSchema.safeParse(options ?? {});
    if (!parsed.success) throw new TypeError(`snapshot options: ${parsed.error.issues.map((issue) => issue.message).join("; ")}`);
    return this.snapshotter.take(page, parsed.data);
  }

  private adoptSandboxPage(): void {
    const value: unknown = this.sandbox.context["page"];
    if (value === this.page) return;
    const page = this.context.pages().find((candidate) => candidate === value);
    if (page === undefined) {
      this.sandbox.context["page"] = this.page;
      this.pending.push(`[event] page was set to something that is not an open tab; page is tabs[${this.tabIndex(this.page)}] again`);
      return;
    }
    this.setActive(page);
  }

  private setActive(page: Page): void {
    this.page = page;
    this.sandbox.context["page"] = page;
    this.refreshTitle(page);
    this.emit("page", page);
    this.emit("changed");
  }

  private tabIndex(page: Page): number {
    return this.context.pages().indexOf(page);
  }

  private event(line: string): void {
    this.pending.push(`[event] ${line}`);
    this.log("event", line);
  }

  private log(kind: LogEntry["kind"], text: string): void {
    const entry = { at: new Date().toISOString(), kind, text };
    this.entries.push(entry);
    if (this.entries.length > logLimit) this.entries.splice(0, this.entries.length - logLimit);
    this.emit("log", entry);
  }

  private refreshTitle(page: Page): void {
    if (page !== this.page || page.isClosed()) return;
    page.title().then(
      (title) => {
        if (page !== this.page || title === this.title) return;
        this.title = title;
        this.emit("changed");
      },
      (error: unknown) => {
        if (!page.isClosed()) console.error(`title read ${this.id}: ${error instanceof Error ? error.message : String(error)}`);
      },
    );
  }

  private onNewPage(page: Page): void {
    if (!this.canOpenPage()) {
      const blockedUrl = page.url();
      void page.close().then(
        () => this.event(`new tab closed: host page cap reached (${blockedUrl})`),
        (error: unknown) => console.error(`close capped page ${this.id}: ${error instanceof Error ? error.message : String(error)}`),
      );
      return;
    }
    this.watchPage(page);
    const index = this.tabIndex(page);
    const announce = async () => {
      try {
        await page.waitForLoadState("domcontentloaded", { timeout: 5000 });
      } catch (error) {
        if (page.isClosed()) return;
        this.log("event", `tab load wait ended: ${error instanceof Error ? error.message : String(error)}`);
      }
      if (page.isClosed()) return;
      const opener = await page.opener();
      const title = await page.title().catch((error: unknown) => {
        console.error(`new page title ${this.id}: ${error instanceof Error ? error.message : String(error)}`);
        return "";
      });
      const kind = opener === null ? "tab opened" : "popup opened";
      this.event(`${kind}: tabs[${index}] "${title}" (${page.url()}). Switch with page = tabs[${index}]`);
      this.emit("changed");
    };
    void announce();
  }

  private watchPage(page: Page): void {
    const video = page.video();
    if (video !== null) this.videos.push(video);
    page.on("framenavigated", (frame) => {
      if (frame !== page.mainFrame()) return;
      const url = frame.url();
      if (url !== "about:blank" && this.urls.at(-1) !== url) {
        this.urls.push(url);
        if (page === this.page) this.log("navigation", url);
        if (this.state === "running" && this.stopping === undefined) this.writeManifest("recording");
      }
      if (page === this.page) this.emit("changed");
    });
    page.on("load", () => this.refreshTitle(page));
    page.on("download", (download) => this.onDownload(download));
    page.on("dialog", (dialog) => this.onDialog(dialog));
    page.on("close", () => this.onClose(page));
  }

  private onDownload(download: Download): void {
    const base = path.basename(download.suggestedFilename()) || "download";
    let name = base;
    for (let n = 1; fs.existsSync(path.join(this.downloadsDir, name)); n += 1) name = `${n}-${base}`;
    const target = path.join(this.downloadsDir, name);
    this.event(`download started: ${base}, saving to ${target}`);
    download.saveAs(target).then(
      () => this.event(`download saved: ${target} (${fs.statSync(target).size} bytes)`),
      (error: unknown) => this.event(`download failed: ${base}: ${error instanceof Error ? error.message : String(error)}`),
    );
  }

  private onDialog(dialog: Dialog): void {
    const type = dialog.type();
    const message = dialog.message().slice(0, 300);
    const handled = type === "beforeunload" ? dialog.accept() : dialog.dismiss();
    handled.then(
      () => this.event(`dialog ${type} ${type === "beforeunload" ? "accepted" : "dismissed"}: "${message}"`),
      (error: unknown) => this.event(`dialog ${type} could not be handled: ${error instanceof Error ? error.message : String(error)}`),
    );
  }

  private onClose(page: Page): void {
    if (this.state !== "running" || this.stopping !== undefined) return;
    this.event(`tab closed: ${page.url()}`);
    if (page !== this.page) {
      this.emit("changed");
      return;
    }
    const remaining = this.context.pages();
    const next = remaining.at(-1);
    if (next !== undefined) {
      this.setActive(next);
      this.event(`page is now tabs[${remaining.length - 1}] (${next.url()})`);
      return;
    }
    this.context.newPage().then(
      (blank) => {
        this.setActive(blank);
        this.event("no tabs were left; page is a new blank tab");
      },
      (error: unknown) => this.event(`no tabs left and a new tab could not open: ${error instanceof Error ? error.message : String(error)}`),
    );
  }

  private async dispatchInput(message: Exclude<LiveClientMessage, { type: "control" }>): Promise<void> {
    const size = this.page.viewportSize() ?? this.viewport;
    const { mouse, keyboard } = this.page;
    switch (message.type) {
      case "mouse": {
        const x = message.x * size.width;
        const y = message.y * size.height;
        const button = message.button === undefined ? {} : { button: message.button };
        if (message.kind === "move") await mouse.move(x, y);
        else if (message.kind === "down") {
          await mouse.move(x, y);
          await mouse.down(button);
        } else await mouse.up(button);
        return;
      }
      case "wheel": {
        await mouse.move(message.x * size.width, message.y * size.height);
        await mouse.wheel(message.deltaX, message.deltaY);
        return;
      }
      case "text": {
        await keyboard.insertText(message.text);
        return;
      }
      case "key": {
        if ([...message.key].length === 1) {
          if (message.kind === "down") await keyboard.type(message.key);
          return;
        }
        if (message.kind === "down") await keyboard.down(message.key);
        else await keyboard.up(message.key);
        return;
      }
      default: {
        const unreachable: never = message;
        throw new Error(`unexpected input message: ${String(unreachable)}`);
      }
    }
  }
}
