import crypto from "node:crypto";
import type { CDPSession, Page } from "playwright-core";
import { WebSocket } from "ws";
import { ServiceError } from "./errors.ts";
import { liveClientMessage, type LiveServerMessage, type LogEntry } from "./protocol.ts";
import type { Session } from "./session.ts";

type ScreencastSettings = { maxWidth: number; maxHeight: number; quality: number; intervalMs: number };
type FrameListener = (frame: Buffer) => void;

type CastTransport =
  | { kind: "none" }
  | { kind: "cdp"; cdp: CDPSession }
  | { kind: "screenshot"; timer: NodeJS.Timeout; active: boolean };

class Screencast {
  private readonly listeners = new Set<FrameListener>();
  private transport: CastTransport = { kind: "none" };
  private latest: Buffer | undefined;
  private lastSent = 0;
  private timer: NodeJS.Timeout | undefined;
  private ops: Promise<unknown> = Promise.resolve();
  private readonly onPage = (page: Page) => this.enqueue(() => this.attach(page));

  private readonly session: Session;
  private readonly settings: ScreencastSettings;

  constructor(session: Session, settings: ScreencastSettings) {
    this.session = session;
    this.settings = settings;
  }

  subscribe(listener: FrameListener): () => void {
    this.listeners.add(listener);
    if (this.latest !== undefined) listener(this.latest);
    if (this.listeners.size === 1) {
      this.session.on("page", this.onPage);
      this.enqueue(() => this.attach(this.session.page));
    }
    return () => {
      this.listeners.delete(listener);
      if (this.listeners.size > 0) return;
      this.session.off("page", this.onPage);
      this.enqueue(() => this.detach());
    };
  }

  private enqueue(operation: () => Promise<void>): void {
    this.ops = this.ops.then(operation).catch((error: unknown) => {
      console.error(`live view ${this.session.id}: ${error instanceof Error ? error.message : String(error)}`);
    });
  }

  private async attach(page: Page): Promise<void> {
    await this.detach();
    if (this.listeners.size === 0 || page.isClosed() || this.session.state !== "running") return;
    if (this.session.screencast === "screenshot") {
      this.startScreenshotLoop(page);
      return;
    }
    const cdp = await this.session.context.newCDPSession(page);
    this.transport = { kind: "cdp", cdp };
    cdp.on("Page.screencastFrame", (frame) => {
      void cdp.send("Page.screencastFrameAck", { sessionId: frame.sessionId }).catch((error: unknown) => {
        if (this.session.state === "running" && this.transport.kind === "cdp") {
          console.error(`screencast ack ${this.session.id}: ${error instanceof Error ? error.message : String(error)}`);
        }
      });
      this.push(Buffer.from(frame.data, "base64"));
    });
    await cdp.send("Page.startScreencast", {
      format: "jpeg",
      quality: this.settings.quality,
      maxWidth: this.settings.maxWidth,
      maxHeight: this.settings.maxHeight,
    });
  }

  private startScreenshotLoop(page: Page): void {
    const state: Extract<CastTransport, { kind: "screenshot" }> = {
      kind: "screenshot",
      active: true,
      timer: setTimeout(() => undefined, 0),
    };
    const tick = async () => {
      if (!state.active || this.listeners.size === 0 || page.isClosed() || this.session.state !== "running") return;
      try {
        const frame = await page.screenshot({ type: "jpeg", quality: this.settings.quality });
        if (state.active) this.push(frame);
      } catch (error) {
        if (state.active && !page.isClosed()) {
          console.error(`screenshot frame ${this.session.id}: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
      if (state.active) state.timer = setTimeout(() => void tick(), Math.max(200, this.settings.intervalMs));
    };
    this.transport = state;
    clearTimeout(state.timer);
    void tick();
  }

  private async detach(): Promise<void> {
    const current = this.transport;
    this.transport = { kind: "none" };
    if (current.kind === "none") return;
    if (current.kind === "screenshot") {
      current.active = false;
      clearTimeout(current.timer);
      return;
    }
    if (this.session.state !== "running" || this.session.context.pages().length === 0) return;
    try {
      await current.cdp.send("Page.stopScreencast");
      await current.cdp.detach();
    } catch (error) {
      if (this.session.state === "running") {
        console.error(`screencast detach ${this.session.id}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }

  private push(frame: Buffer): void {
    this.latest = frame;
    if (this.timer !== undefined) return;
    const delay = Math.max(0, this.lastSent + this.settings.intervalMs - Date.now());
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.lastSent = Date.now();
      const latest = this.latest;
      if (latest === undefined) return;
      for (const listener of this.listeners) listener(latest);
    }, delay);
  }
}

function parseJson(text: string): { ok: true; value: unknown } | { ok: false; error: string } {
  try {
    return { ok: true, value: JSON.parse(text) };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

type LiveViewSettings = { full: ScreencastSettings; thumb: ScreencastSettings };

export class LiveView {
  private readonly casts = new WeakMap<Session, { full: Screencast; thumb: Screencast }>();
  private readonly settings: LiveViewSettings;

  constructor(settings: LiveViewSettings) {
    this.settings = settings;
  }

  connect(session: Session, socket: WebSocket, profile: "full" | "thumb"): void {
    const viewer = `v_${crypto.randomBytes(4).toString("hex")}`;
    const send = (message: LiveServerMessage) => {
      if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(message));
    };
    send({ type: "hello", viewer, session: session.toRecord(), log: profile === "full" ? session.history : [] });
    if (session.state !== "running") {
      socket.close(1000, "session is not running");
      return;
    }
    const onChanged = () => {
      send({ type: "session", session: session.toRecord() });
      if (session.state !== "running") socket.close(1000, `session ${session.state}`);
    };
    const onLog = (entry: LogEntry) => send({ type: "log", entry });
    session.on("changed", onChanged);
    if (profile === "full") session.on("log", onLog);
    const unsubscribe = this.cast(session)[profile].subscribe((frame) => {
      if (socket.readyState === WebSocket.OPEN && socket.bufferedAmount < 4_000_000) socket.send(frame, { binary: true });
    });
    socket.on("message", (data, isBinary) => {
      if (isBinary || profile !== "full") {
        send({ type: "error", message: "this connection accepts JSON control messages on the full profile only" });
        return;
      }
      const raw = parseJson(data.toString());
      if (!raw.ok) {
        send({ type: "error", message: `invalid JSON: ${raw.error}` });
        return;
      }
      const parsed = liveClientMessage.safeParse(raw.value);
      if (!parsed.success) {
        send({ type: "error", message: `invalid message: ${parsed.error.issues.map((issue) => issue.message).join("; ")}` });
        return;
      }
      const message = parsed.data;
      const report = (error: unknown) => send({ type: "error", message: error instanceof Error ? error.message : String(error) });
      try {
        if (message.type === "control") {
          if (message.action === "take") session.takeControl(viewer);
          else session.releaseControl(viewer);
          return;
        }
        session.input(viewer, message).catch(report);
      } catch (error) {
        if (!(error instanceof ServiceError)) throw error;
        report(error);
      }
    });
    socket.on("close", () => {
      unsubscribe();
      session.off("changed", onChanged);
      session.off("log", onLog);
      session.releaseControl(viewer);
    });
  }

  private cast(session: Session): { full: Screencast; thumb: Screencast } {
    let casts = this.casts.get(session);
    if (casts === undefined) {
      casts = { full: new Screencast(session, this.settings.full), thumb: new Screencast(session, this.settings.thumb) };
      this.casts.set(session, casts);
    }
    return casts;
  }
}
