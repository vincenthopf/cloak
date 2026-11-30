import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { z } from "zod";

export class VaultError extends Error {
  override name = "VaultError";
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

const policy = z.enum(["session", "ask", "never"]);
const pending = z.object({ requestId: z.string(), phrase: z.string() });
const gate = {
  pending: z.object({ pending }),
  refused: z.object({ refused: z.string() }),
  confirm: z.object({ confirm: z.object({ ref: z.string(), title: z.string(), site: z.string() }) }),
};

function gated<T extends z.ZodRawShape>(shape: T) {
  return z.union([z.object(shape), gate.pending, gate.refused, gate.confirm]);
}

export const brokerLogin = z.object({ ref: z.string(), title: z.string(), username: z.string(), policy, hasTotp: z.boolean() });
export const brokerItem = brokerLogin.extend({ uris: z.array(z.string()) });

const responseSchemas = {
  status: z.object({
    locked: z.boolean(),
    windowEndsAt: z.string().optional(),
    pending: pending.extend({ createdAt: z.string() }).optional(),
    account: z.string(),
    server: z.string(),
  }),
  "logins.match": z.union([z.object({ logins: z.array(brokerLogin) }), gate.pending]),
  "items.list": z.union([z.object({ items: z.array(brokerItem) }), gate.pending]),
  "fill.payload": gated({ fields: z.object({ username: z.string().optional(), password: z.string().optional() }) }),
  "totp.payload": gated({ code: z.string(), expiresIn: z.number() }),
  generate: z.object({ generatedRef: z.string() }),
  "generated.payload": z.object({ value: z.string() }),
  save: z.union([z.object({ ref: z.string(), created: z.boolean() }), gate.pending, gate.refused]),
  "approvals.list": z.object({
    approvals: z.array(z.object({ requestId: z.string(), phrase: z.string(), createdAt: z.string(), session: z.string(), purpose: z.string() })),
    asks: z.array(z.object({ ref: z.string(), title: z.string(), site: z.string(), session: z.string(), purpose: z.string(), createdAt: z.string() })),
  }),
  "ask.confirm": z.object({ ok: z.boolean() }),
  "audit.list": z.object({
    entries: z.array(
      z.object({
        at: z.string(),
        session: z.string(),
        purpose: z.string(),
        op: z.string(),
        ref: z.string().nullish(),
        title: z.string().nullish(),
        site: z.string().nullish(),
        outcome: z.string(),
      }),
    ),
  }),
  lock: z.object({ locked: z.literal(true) }),
};

export type BrokerOp = keyof typeof responseSchemas;
export type BrokerResponse<K extends BrokerOp> = z.infer<(typeof responseSchemas)[K]>;
const responses: { [K in BrokerOp]: z.ZodType<BrokerResponse<K>> } = responseSchemas;
export type BrokerRequest<K extends BrokerOp> = Requests[K];

type Requests = {
  status: Record<string, never>;
  "logins.match": { url: string };
  "items.list": Record<string, never>;
  "fill.payload": { ref: string; url: string };
  "totp.payload": { ref: string; url: string };
  generate: { length?: number; words?: number; kind: "password" | "passphrase" };
  "generated.payload": { generatedRef: string };
  save: { url: string; title: string; username: string; password?: string; generatedRef?: string; notes?: string };
  "approvals.list": Record<string, never>;
  "ask.confirm": { ref: string; approve: boolean };
  "audit.list": { session?: string; limit?: number };
  lock: Record<string, never>;
};

export type BrokerContext = { session: string; purpose: string };

const envelope = z.object({ id: z.string(), error: z.object({ code: z.string(), message: z.string() }).optional() });

const maxLine = 4 * 1024 * 1024;

export function socketCandidates(configured: string | undefined): string[] {
  if (configured !== undefined) return [configured];
  const runtime = process.env.XDG_RUNTIME_DIR;
  const fallback = path.join(os.homedir(), ".config", "vaultfill-agents", "agents.sock");
  return runtime === undefined || runtime === "" ? [fallback] : [path.join(runtime, "vaultfill", "agents.sock"), fallback];
}

export class BrokerClient {
  private readonly candidates: string[];
  private readonly timeoutMs: number;

  constructor(configured: string | undefined, timeoutMs: number) {
    this.candidates = socketCandidates(configured);
    this.timeoutMs = timeoutMs;
  }

  get socketPath(): string {
    return this.candidates.find((candidate) => fs.existsSync(candidate)) ?? this.candidates[0] ?? "";
  }

  async call<K extends BrokerOp>(op: K, extra: BrokerRequest<K>, context: BrokerContext): Promise<BrokerResponse<K>> {
    const socket = this.socketPath;
    if (!fs.existsSync(socket)) throw new VaultError("broker_not_running", `broker not running at ${socket}`);
    const id = `c_${crypto.randomBytes(6).toString("hex")}`;
    const line = await this.exchange(socket, `${JSON.stringify({ id, op, session: context.session, purpose: context.purpose, ...extra })}\n`, op);
    let raw: unknown;
    try {
      raw = JSON.parse(line);
    } catch {
      throw new VaultError("bad_response", `broker sent a line that is not JSON for ${op}`);
    }
    const head = envelope.safeParse(raw);
    if (!head.success) throw new VaultError("bad_response", `broker sent an unexpected ${op} envelope: ${z.prettifyError(head.error)}`);
    if (head.data.id !== id) throw new VaultError("bad_response", `broker answered ${op} with id ${head.data.id}, expected ${id}`);
    if (head.data.error !== undefined) throw new VaultError(head.data.error.code, `broker refused ${op}: ${head.data.error.message}`);
    const parsed = responses[op].safeParse(raw);
    if (!parsed.success) throw new VaultError("bad_response", `broker sent an unexpected ${op} response: ${z.prettifyError(parsed.error)}`);
    return parsed.data;
  }

  private exchange(socketPath: string, request: string, op: string): Promise<string> {
    return new Promise((resolve, reject) => {
      const socket = net.createConnection(socketPath);
      let buffer = "";
      let settled = false;
      const finish = (error: VaultError | undefined, line?: string) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        socket.destroy();
        if (error !== undefined) reject(error);
        else resolve(line ?? "");
      };
      const timer = setTimeout(() => finish(new VaultError("timeout", `broker at ${socketPath} did not answer ${op} within ${this.timeoutMs / 1000} s`)), this.timeoutMs);
      socket.setEncoding("utf8");
      socket.on("connect", () => socket.write(request));
      socket.on("data", (chunk: string) => {
        buffer += chunk;
        const end = buffer.indexOf("\n");
        if (end !== -1) finish(undefined, buffer.slice(0, end));
        else if (buffer.length > maxLine) finish(new VaultError("bad_response", `broker answer to ${op} is over ${maxLine} bytes without a newline`));
      });
      socket.on("error", (error: NodeJS.ErrnoException) => {
        const down = error.code === "ENOENT" || error.code === "ECONNREFUSED";
        finish(new VaultError(down ? "broker_not_running" : "broker_error", down ? `broker not running at ${socketPath}` : `broker at ${socketPath}: ${error.message}`));
      });
      socket.on("end", () => finish(new VaultError("bad_response", `broker closed the connection before answering ${op}`)));
    });
  }
}
