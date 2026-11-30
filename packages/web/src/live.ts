import { liveServerMessage, type LiveClientMessage, type LiveServerMessage } from "@cloak/server/protocol";
import { liveSocketUrl } from "./api.ts";

export type LiveHandlers = {
  onMessage?: (message: LiveServerMessage) => void;
  onClose?: (reason: string) => void;
};

export class LiveConnection {
  readonly canvas: HTMLCanvasElement;
  private readonly socket: WebSocket;
  private readonly context: CanvasRenderingContext2D;
  private drawing = false;
  private queued: Blob | undefined;

  constructor(id: string, profile: "full" | "thumb", canvas: HTMLCanvasElement, handlers: LiveHandlers = {}) {
    this.canvas = canvas;
    const context = canvas.getContext("2d");
    if (context === null) throw new Error("canvas 2d context is unavailable");
    this.context = context;
    this.socket = new WebSocket(liveSocketUrl(id, profile));
    this.socket.binaryType = "blob";
    this.socket.addEventListener("message", (event: MessageEvent<unknown>) => {
      if (event.data instanceof Blob) {
        this.draw(event.data);
        return;
      }
      if (typeof event.data !== "string") return;
      const parsed = liveServerMessage.safeParse(JSON.parse(event.data));
      if (!parsed.success) throw new Error(`unexpected live message: ${parsed.error.message}`);
      handlers.onMessage?.(parsed.data);
    });
    this.socket.addEventListener("close", (event) => handlers.onClose?.(event.reason || `closed with code ${event.code}`));
  }

  send(message: LiveClientMessage): void {
    if (this.socket.readyState === WebSocket.OPEN) this.socket.send(JSON.stringify(message));
  }

  close(): void {
    this.socket.close();
  }

  private draw(frame: Blob): void {
    if (this.drawing) {
      this.queued = frame;
      return;
    }
    this.drawing = true;
    void createImageBitmap(frame).then((bitmap) => {
      if (this.canvas.width !== bitmap.width || this.canvas.height !== bitmap.height) {
        this.canvas.width = bitmap.width;
        this.canvas.height = bitmap.height;
      }
      this.context.drawImage(bitmap, 0, 0);
      bitmap.close();
      this.canvas.dataset.frames = String(Number(this.canvas.dataset.frames ?? "0") + 1);
      this.drawing = false;
      const next = this.queued;
      this.queued = undefined;
      if (next !== undefined) this.draw(next);
    });
  }
}

const buttons = ["left", "middle", "right"] as const;

export function attachInput(canvas: HTMLCanvasElement, connection: LiveConnection, enabled: () => boolean): () => void {
  const point = (event: MouseEvent) => {
    const box = canvas.getBoundingClientRect();
    return {
      x: Math.min(1, Math.max(0, (event.clientX - box.left) / box.width)),
      y: Math.min(1, Math.max(0, (event.clientY - box.top) / box.height)),
    };
  };
  let pendingMove: MouseEvent | undefined;
  const onMove = (event: PointerEvent) => {
    if (!enabled()) return;
    if (pendingMove === undefined) {
      requestAnimationFrame(() => {
        if (pendingMove !== undefined) connection.send({ type: "mouse", kind: "move", ...point(pendingMove) });
        pendingMove = undefined;
      });
    }
    pendingMove = event;
  };
  const onButton = (kind: "down" | "up") => (event: PointerEvent) => {
    if (!enabled()) return;
    event.preventDefault();
    if (kind === "down") {
      canvas.focus();
      canvas.setPointerCapture(event.pointerId);
    }
    const button = buttons[event.button] ?? "left";
    connection.send({ type: "mouse", kind, button, ...point(event) });
  };
  const onWheel = (event: WheelEvent) => {
    if (!enabled()) return;
    event.preventDefault();
    connection.send({ type: "wheel", ...point(event), deltaX: event.deltaX, deltaY: event.deltaY });
  };
  const onKey = (kind: "down" | "up") => (event: KeyboardEvent) => {
    if (!enabled() || event.isComposing) return;
    event.preventDefault();
    if (kind === "down" || [...event.key].length !== 1) connection.send({ type: "key", kind, key: event.key });
  };
  const onContext = (event: Event) => {
    if (enabled()) event.preventDefault();
  };
  const down = onButton("down");
  const up = onButton("up");
  const keyDown = onKey("down");
  const keyUp = onKey("up");
  canvas.addEventListener("pointermove", onMove);
  canvas.addEventListener("pointerdown", down);
  canvas.addEventListener("pointerup", up);
  canvas.addEventListener("wheel", onWheel, { passive: false });
  canvas.addEventListener("keydown", keyDown);
  canvas.addEventListener("keyup", keyUp);
  canvas.addEventListener("contextmenu", onContext);
  return () => {
    canvas.removeEventListener("pointermove", onMove);
    canvas.removeEventListener("pointerdown", down);
    canvas.removeEventListener("pointerup", up);
    canvas.removeEventListener("wheel", onWheel);
    canvas.removeEventListener("keydown", keyDown);
    canvas.removeEventListener("keyup", keyUp);
    canvas.removeEventListener("contextmenu", onContext);
  };
}
