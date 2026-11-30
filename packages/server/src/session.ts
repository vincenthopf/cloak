import { EventEmitter } from "node:events";
import fs from "node:fs";
import path from "node:path";
import type { BrowserContext, Dialog, Download, Page, Video } from "playwright-core";
import { ServiceError } from "./errors.ts";
import { Membrane, scrubArchive, Secrets, secretMark } from "./masking.ts";
import type { LiveClientMessage, LogEntry, Manifest, SessionRecord } from "./protocol.ts";
import type { Recordings } from "./recordings.ts";
import { createSandbox, execute, Output, type Sandbox } from "./runner.ts";
import { snapshotOptionsSchema, Snapshotter } from "./snapshot.ts";
import type { Viewport } from "./config.ts";
import { createVault, type VaultService } from "./vault.ts";

export type SessionLimits = {
  runTimeoutMs: number;
  outputBytes: number;
  takeoverWaitMs: number;
  snapshotChars: number;
  textChars: number;
};

export type SessionInit = {
  id: string;
  context: BrowserContext;
  browserVersion: string;
  viewport: Viewport;
  record: boolean;
  recordings: Recordings;
  limits: SessionLimits;
  liveUrl: string;
  vault: VaultService;
  vaultUrl: string;
};

type RunOutcome = { ok: boolean; output: string; error: string | null; durationMs: number };

type SessionEvents = { log: [LogEntry]; changed: []; page: [Page] };

const logLimit = 300;

export class Session extends EventEmitter<SessionEvents> {
  readonly id: string;
  readonly context: BrowserContext;
  readonly viewport: Viewport;
  readonly record: boolean;
  readonly createdAt = new Date();
  state: "running" | "stopped" | "failed" = "running";
  page: Page;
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
  private queue: Promise<unknown> = Promise.resolve();
  private inputQueue: Promise<unknown> = Promise.resolve();
  private runStatus: ((message: string) => void) | undefined;
  private runDeadline = 0;
  private purpose = "not given";
  private readonly secrets = new Secrets();
  private readonly membrane = new Membrane(this.secrets);
  private readonly vault: VaultService;
  private readonly sandbox: Sandbox;
  private readonly snapshotter: Snapshotter;
  private readonly manifestBase: Omit<Manifest, "endedAt" | "outcome" | "urls" | "files">;

  private readonly recordings: Recordings;
  private readonly limits: SessionLimits;
  private readonly liveUrl: string;

  private constructor(init: SessionInit, page: Page) {
    super();
    this.recordings = init.recordings;
    this.limits = init.limits;
    this.liveUrl = init.liveUrl;
    this.vault = init.vault;
    this.id = init.id;
    this.context = init.context;
    this.viewport = init.viewport;
    this.record = init.record;
    this.page = page;
    this.snapshotter = new Snapshotter(
      { maxChars: init.limits.snapshotChars, textChars: init.limits.textChars },
      { secretRefs: (target, refs) => this.secretRefs(target, refs), redact: (text) => this.secrets.redact(text), mark: secretMark },
    );
    this.manifestBase = {
      version: 1,
      sessionId: init.id,
      engine: "cloakbrowser",
      browserVersion: init.browserVersion,
      viewport: init.viewport,
      record: init.record,
      startedAt: this.createdAt.toISOString(),
    };
    const vault = createVault(init.vault, {
      id: init.id,
      vaultUrl: init.vaultUrl,
      secrets: this.secrets,
      page: (value) => this.tab(value, "vault"),
      event: (text) => this.inlineEvent(text),
      status: (text) => this.runStatus?.(text),
      deadline: () => this.runDeadline,
      purpose: () => this.purpose,
    });
    this.sandbox = createSandbox(
      `session ${init.id}`,
      { page: this.membrane.wrap(page), snapshot: (target: unknown, options: unknown) => this.snapshot(target, options), vault },
      () => this.context.pages().map((tab) => this.membrane.wrap(tab)),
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
    session.log("state", `session started at ${init.viewport.width}x${init.viewport.height}${init.record ? ", recording" : ""}`);
    return session;
  }

  get downloadsDir(): string {
    return path.join(this.recordings.dir(this.id), "downloads");
  }

  get history(): LogEntry[] {
    return [...this.entries];
  }

  toRecord(): SessionRecord {
    return {
      id: this.id,
      state: this.state,
      createdAt: this.createdAt.toISOString(),
      stoppedAt: this.stoppedAt?.toISOString() ?? null,
      viewport: this.viewport,
      record: this.record,
      url: this.secrets.redact(this.state === "running" ? this.page.url() : (this.urls.at(-1) ?? "")),
      title: this.secrets.redact(this.title),
      tabs: this.state === "running" ? this.context.pages().length : 0,
      control: this.control === undefined ? null : { holder: this.control.holder, since: this.control.since.toISOString() },
      liveUrl: this.liveUrl,
      failure: this.failure ?? null,
    };
  }

  run(code: string, status: (message: string) => void, purpose: string | undefined): Promise<RunOutcome> {
    const job = this.queue.then(() => this.runNow(code, status, purpose));
    this.queue = job.catch(() => undefined);
    return job;
  }

  takeControl(viewer: string): void {
    this.assertRunning();
    if (this.control !== undefined && this.control.holder !== viewer) {
      throw new ServiceError(409, "control_held", `another viewer has held control since ${this.control.since.toISOString()}`);
    }
    if (this.control !== undefined) return;
    this.control = { holder: viewer, since: new Date() };
    this.log("control", "a human took control; agent runs wait for hand-back");
    this.emit("changed");
  }

  releaseControl(viewer: string): void {
    if (this.control?.holder !== viewer) return;
    this.control = undefined;
    this.pending.push("[event] user took over and handed back; take a new snapshot");
    this.log("control", "control handed back to the agent");
    for (const resolve of this.handbackWaiters.splice(0)) resolve();
    this.emit("changed");
  }

  input(viewer: string, message: Exclude<LiveClientMessage, { type: "control" }>): Promise<void> {
    this.assertRunning();
    if (this.control?.holder !== viewer) throw new ServiceError(409, "not_in_control", "take over before sending input");
    const job = this.inputQueue.then(() => this.dispatchInput(message));
    this.inputQueue = job.catch(() => undefined);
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

  private async finish(outcome: "stopped" | "failed", reason: string | undefined): Promise<void> {
    if (this.state !== "running") return;
    if (outcome === "stopped") {
      if (this.record) {
        const trace = path.join(this.recordings.dir(this.id), "trace.zip");
        await this.context.tracing.stop({ path: trace });
        const scrubbed = scrubArchive(trace, this.secrets);
        if (scrubbed > 0) this.log("state", `masked vault values in ${scrubbed} trace entries`);
      }
      await this.context.close();
    }
    this.vault.dropSession(this.id);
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

  private async runNow(code: string, status: (message: string) => void, purpose: string | undefined): Promise<RunOutcome> {
    this.assertRunning();
    if (this.control !== undefined) {
      status(`waiting: a human has held control in the web UI since ${this.control.since.toISOString()}`);
      await this.waitForHandback();
      this.assertRunning();
    }
    const started = Date.now();
    if (purpose !== undefined) this.purpose = purpose;
    this.runStatus = status;
    this.runDeadline = started + this.limits.runTimeoutMs - 5000;
    const output = new Output(this.limits.outputBytes, (text) => this.secrets.redact(text));
    for (const line of this.late.splice(0)) output.line(`[late output] ${line}`);
    for (const line of this.pending.splice(0)) output.line(line);
    this.log("run", "run started");
    const result = await execute(this.sandbox, code, output, this.limits.runTimeoutMs);
    this.runStatus = undefined;
    this.runDeadline = 0;
    const error = result.error === null ? null : this.secrets.redact(result.error);
    this.adoptSandboxPage();
    for (const line of this.pending.splice(0)) output.line(line);
    const durationMs = Date.now() - started;
    this.log("run", `run ${result.ok ? "finished" : "failed"} in ${(durationMs / 1000).toFixed(1)} s${error === null ? "" : `: ${error.split("\n")[0] ?? ""}`}`);
    this.refreshTitle(this.page);
    return { ok: result.ok, output: output.text(), error, durationMs };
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

  private tab(value: unknown, what: string): Page {
    const raw = this.membrane.unwrap(value);
    const page = this.context.pages().find((candidate) => candidate === raw);
    if (page === undefined) throw new TypeError(`${what}(page, ...) needs a tab of this session as its first argument`);
    return page;
  }

  private async secretRefs(page: Page, refs: string[]): Promise<Set<string>> {
    const fields = await this.secrets.fieldsOf(page);
    const found = new Set<string>();
    if (fields.length === 0) return found;
    for (const ref of refs) {
      const handle = await page.getByRef(ref).elementHandle({ timeout: 1000 }).catch(() => null);
      if (handle === null) continue;
      const frame = await handle.ownerFrame();
      const same = fields.filter((field) => field.frame === frame).map((field) => field.handle);
      const tagged = same.length > 0 && (await handle.evaluate((element, list) => list.includes(element), same).catch(() => false));
      await handle.dispose();
      if (tagged) found.add(ref);
    }
    return found;
  }

  private snapshot(target: unknown, options: unknown) {
    const page = this.tab(target, "snapshot");
    const parsed = snapshotOptionsSchema.safeParse(options ?? {});
    if (!parsed.success) throw new TypeError(`snapshot options: ${parsed.error.issues.map((issue) => issue.message).join("; ")}`);
    return this.snapshotter.take(page, parsed.data);
  }

  private adoptSandboxPage(): void {
    const value = this.membrane.unwrap(this.sandbox.context["page"]);
    if (value === this.page) return;
    const page = this.context.pages().find((candidate) => candidate === value);
    if (page === undefined) {
      this.sandbox.context["page"] = this.membrane.wrap(this.page);
      this.pending.push(`[event] page was set to something that is not an open tab; page is tabs[${this.tabIndex(this.page)}] again`);
      return;
    }
    this.setActive(page);
  }

  private setActive(page: Page): void {
    this.page = page;
    this.sandbox.context["page"] = this.membrane.wrap(page);
    this.refreshTitle(page);
    this.emit("page", page);
    this.emit("changed");
  }

  private tabIndex(page: Page): number {
    return this.context.pages().indexOf(page);
  }

  private event(line: string): void {
    this.pending.push(`[event] ${this.secrets.redact(line)}`);
    this.log("event", line);
  }

  private inlineEvent(text: string): void {
    const line = `[event] ${this.secrets.redact(text)}`;
    if (!this.sandbox.write(line)) this.pending.push(line);
    this.log("event", text);
  }

  private log(kind: LogEntry["kind"], text: string): void {
    const entry = { at: new Date().toISOString(), kind, text: this.secrets.redact(text) };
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
      () => undefined,
    );
  }

  private onNewPage(page: Page): void {
    this.watchPage(page);
    const index = this.tabIndex(page);
    page
      .waitForLoadState("domcontentloaded", { timeout: 5000 })
      .catch(() => undefined)
      .then(async () => {
        if (page.isClosed()) return;
        const opener = await page.opener();
        const title = await page.title().catch(() => "");
        const kind = opener === null ? "tab opened" : "popup opened";
        this.event(`${kind}: tabs[${index}] "${title}" (${page.url()}). Switch with page = tabs[${index}]`);
        this.emit("changed");
      });
  }

  private watchPage(page: Page): void {
    const video = page.video();
    if (video !== null) this.videos.push(video);
    page.on("framenavigated", (frame) => {
      if (frame !== page.mainFrame()) return;
      const url = frame.url();
      const shown = this.secrets.redact(url);
      if (url !== "about:blank" && this.urls.at(-1) !== shown) {
        this.urls.push(shown);
        if (page === this.page) this.log("navigation", shown);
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
    if (message.type === "mouse") {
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
    if (message.type === "wheel") {
      await mouse.move(message.x * size.width, message.y * size.height);
      await mouse.wheel(message.deltaX, message.deltaY);
      return;
    }
    if ([...message.key].length === 1) {
      if (message.kind === "down") await keyboard.type(message.key);
      return;
    }
    if (message.kind === "down") await keyboard.down(message.key);
    else await keyboard.up(message.key);
  }
}
