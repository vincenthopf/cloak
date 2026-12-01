import { liveServerMessage, type LiveClientMessage, type LiveServerMessage } from "@cloak/server/protocol";
import { liveSocketUrl } from "./api.ts";

type LiveHandlers = {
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
const relaySentinel = "\u200B";
const relaySpecialKeys = new Set([
  "Enter",
  "Backspace",
  "Tab",
  "Escape",
  "ArrowUp",
  "ArrowDown",
  "ArrowLeft",
  "ArrowRight",
]);

function sendKeyTap(connection: LiveConnection, key: string): void {
  connection.send({ type: "key", kind: "down", key });
  connection.send({ type: "key", kind: "up", key });
}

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
      if (event.pointerType !== "touch") canvas.focus();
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

export function attachMobileKeyboard(
  input: HTMLInputElement,
  connection: LiveConnection,
  enabled: () => boolean,
): () => void {
  let composing = false;

  const resetSentinel = () => {
    input.value = relaySentinel;
    input.setSelectionRange(1, 1);
  };

  const flushText = () => {
    const raw = input.value;
    if (raw === "") {
      sendKeyTap(connection, "Backspace");
      resetSentinel();
      return;
    }
    const cleaned = raw.replaceAll(relaySentinel, "");
    if (cleaned.length > 0) connection.send({ type: "text", text: cleaned });
    resetSentinel();
  };

  const onFocus = () => {
    if (!enabled()) return;
    resetSentinel();
  };

  const onBlur = () => {
    composing = false;
    input.value = "";
  };

  const onCompositionStart = () => {
    composing = true;
  };

  const onCompositionEnd = () => {
    composing = false;
    if (!enabled()) return;
    flushText();
  };

  const onInput = (event: Event) => {
    if (!enabled() || composing) return;
    const inputEvent = event as InputEvent;
    if (inputEvent.inputType === "deleteContentBackward" && input.value === "") {
      sendKeyTap(connection, "Backspace");
      resetSentinel();
      return;
    }
    if (inputEvent.inputType === "insertLineBreak") {
      sendKeyTap(connection, "Enter");
      resetSentinel();
      return;
    }
    flushText();
  };

  const onKeyDown = (event: KeyboardEvent) => {
    if (!enabled() || composing || event.isComposing) return;
    if (relaySpecialKeys.has(event.key)) {
      event.preventDefault();
      sendKeyTap(connection, event.key);
      resetSentinel();
    }
  };

  const onPaste = (event: ClipboardEvent) => {
    if (!enabled()) return;
    const text = event.clipboardData?.getData("text") ?? "";
    if (text === "") return;
    event.preventDefault();
    connection.send({ type: "text", text });
    resetSentinel();
  };

  input.addEventListener("focus", onFocus);
  input.addEventListener("blur", onBlur);
  input.addEventListener("compositionstart", onCompositionStart);
  input.addEventListener("compositionend", onCompositionEnd);
  input.addEventListener("input", onInput);
  input.addEventListener("keydown", onKeyDown);
  input.addEventListener("paste", onPaste);

  return () => {
    input.removeEventListener("focus", onFocus);
    input.removeEventListener("blur", onBlur);
    input.removeEventListener("compositionstart", onCompositionStart);
    input.removeEventListener("compositionend", onCompositionEnd);
    input.removeEventListener("input", onInput);
    input.removeEventListener("keydown", onKeyDown);
    input.removeEventListener("paste", onPaste);
  };
}
