import fs from "node:fs";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import path from "node:path";
import { WebSocketServer } from "ws";
import { z } from "zod";
import type { Auth } from "./auth.ts";
import type { Config } from "./config.ts";
import { ServiceError } from "./errors.ts";
import type { LiveView } from "./live-view.ts";
import { availableMemoryMb } from "./memory.ts";
import { createSessionBody, runBody, vaultConfirmBody, type HealthRecord, type RunLine } from "./protocol.ts";
import type { Recordings } from "./recordings.ts";
import type { Sessions } from "./sessions.ts";
import type { VaultService } from "./vault.ts";

export type HttpDeps = {
  config: Config;
  auth: Auth;
  sessions: Sessions;
  recordings: Recordings;
  liveView: LiveView;
  vault: VaultService;
  webDir: string;
  version: string;
};

type Context = { request: IncomingMessage; response: ServerResponse; url: URL; client: string };
type Handler = (context: Context, params: string[]) => Promise<void>;
type Route = { method: string; pattern: RegExp; handler: Handler };

const contentTypes: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".woff2": "font/woff2",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".webm": "video/webm",
  ".zip": "application/zip",
  ".json": "application/json",
};

const securityHeaders = {
  "content-security-policy": "default-src 'self'; img-src 'self' blob: data:; media-src 'self'; connect-src 'self'; style-src 'self'; frame-ancestors 'none'",
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
};

function sendJson(response: ServerResponse, status: number, body: unknown): void {
  response.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
  response.end(JSON.stringify(body));
}

function sendError(response: ServerResponse, status: number, reason: string, message: string): void {
  if (response.headersSent) {
    response.end();
    return;
  }
  sendJson(response, status, { error: { reason, message } });
}

async function readBody(request: IncomingMessage, limit: number): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
    size += buffer.length;
    if (size > limit) throw new ServiceError(413, "body_too_large", `request body is over ${limit} bytes`);
    chunks.push(buffer);
  }
  return Buffer.concat(chunks).toString("utf8");
}

async function readJson<T>(request: IncomingMessage, schema: z.ZodType<T>): Promise<T> {
  const text = await readBody(request, 1_048_576);
  let raw: unknown;
  try {
    raw = text === "" ? {} : JSON.parse(text);
  } catch {
    throw new ServiceError(400, "invalid_json", "request body is not valid JSON");
  }
  const parsed = schema.safeParse(raw);
  if (!parsed.success) throw new ServiceError(400, "invalid_body", z.prettifyError(parsed.error));
  return parsed.data;
}

function serveFile(context: Context, file: string, download: boolean): void {
  const stat = fs.statSync(file);
  const type = contentTypes[path.extname(file)] ?? "application/octet-stream";
  const headers: Record<string, string> = { "content-type": type, "accept-ranges": "bytes", "cache-control": "no-store" };
  if (download) headers["content-disposition"] = `attachment; filename="${path.basename(file)}"`;
  const range = /^bytes=(\d*)-(\d*)$/.exec(context.request.headers.range ?? "");
  if (range !== null && stat.size > 0) {
    const start = range[1] === "" || range[1] === undefined ? stat.size - Number(range[2]) : Number(range[1]);
    const end = range[2] === "" || range[2] === undefined || range[1] === "" ? stat.size - 1 : Math.min(Number(range[2]), stat.size - 1);
    if (start < 0 || start > end || start >= stat.size) {
      context.response.writeHead(416, { "content-range": `bytes */${stat.size}` });
      context.response.end();
      return;
    }
    context.response.writeHead(206, { ...headers, "content-range": `bytes ${start}-${end}/${stat.size}`, "content-length": String(end - start + 1) });
    fs.createReadStream(file, { start, end }).pipe(context.response);
    return;
  }
  context.response.writeHead(200, { ...headers, "content-length": String(stat.size) });
  fs.createReadStream(file).pipe(context.response);
}

export function createServer(deps: HttpDeps): http.Server {
  const { auth, sessions, recordings, liveView, vault, config } = deps;

  const routes: Route[] = [
    {
      method: "GET",
      pattern: /^\/api\/health$/,
      handler: async ({ response, client }) => {
        const health: HealthRecord = {
          version: deps.version,
          client,
          browser: sessions.browserStatus,
          memory: { availableMb: availableMemoryMb(), floorMb: config.sessions.minAvailableMemoryMb },
          sessions: { running: sessions.running().length, max: config.sessions.max },
        };
        sendJson(response, 200, health);
      },
    },
    {
      method: "GET",
      pattern: /^\/api\/sessions$/,
      handler: async ({ response }) => sendJson(response, 200, { sessions: sessions.list().map((session) => session.toRecord()) }),
    },
    {
      method: "POST",
      pattern: /^\/api\/sessions$/,
      handler: async ({ request, response }) => {
        const body = await readJson(request, createSessionBody);
        const session = await sessions.create(body, () => undefined);
        sendJson(response, 201, session.toRecord());
      },
    },
    {
      method: "GET",
      pattern: /^\/api\/sessions\/(s_[a-z0-9]+)$/,
      handler: async ({ response }, [id]) => sendJson(response, 200, sessions.get(id ?? "").toRecord()),
    },
    {
      method: "POST",
      pattern: /^\/api\/sessions\/(s_[a-z0-9]+)\/stop$/,
      handler: async ({ response }, [id]) => {
        const { session, changed } = await sessions.stop(id ?? "");
        sendJson(response, 200, { outcome: changed ? "stopped" : "unchanged", session: session.toRecord() });
      },
    },
    {
      method: "DELETE",
      pattern: /^\/api\/sessions\/(s_[a-z0-9]+)$/,
      handler: async ({ response, url }, [id]) => {
        if (url.searchParams.get("dryRun") === "1") {
          sendJson(response, 200, { outcome: "planned", ...sessions.preview(id ?? "") });
          return;
        }
        sendJson(response, 200, { outcome: "deleted", ...(await sessions.delete(id ?? "")) });
      },
    },
    {
      method: "POST",
      pattern: /^\/api\/sessions\/(s_[a-z0-9]+)\/runs$/,
      handler: async ({ request, response }, [id]) => {
        const session = sessions.get(id ?? "");
        const body = await readJson(request, runBody);
        response.writeHead(200, { "content-type": "application/x-ndjson", "cache-control": "no-store" });
        const write = (line: RunLine) => response.write(`${JSON.stringify(line)}\n`);
        try {
          const result = await session.run(body.code, (message) => write({ type: "status", message }), body.purpose);
          write({ type: "result", ...result });
        } catch (error) {
          if (!(error instanceof ServiceError)) throw error;
          write({ type: "result", ok: false, output: "", error: error.message, durationMs: 0 });
        }
        response.end();
      },
    },
    {
      method: "GET",
      pattern: /^\/api\/vault\/status$/,
      handler: async ({ response, client }) => sendJson(response, 200, await vault.status(client)),
    },
    {
      method: "GET",
      pattern: /^\/api\/vault\/approvals$/,
      handler: async ({ response, client }) => sendJson(response, 200, { approvals: await vault.approvals(client) }),
    },
    {
      method: "POST",
      pattern: /^\/api\/vault\/approvals\/(ask_[a-z0-9]+)\/confirm$/,
      handler: async ({ request, response, client }, [id]) => {
        const body = await readJson(request, vaultConfirmBody);
        sendJson(response, 200, await vault.confirm(id ?? "", body.approve, client));
      },
    },
    {
      method: "GET",
      pattern: /^\/api\/vault\/audit$/,
      handler: async ({ response, url, client }) => {
        const session = url.searchParams.get("session") ?? undefined;
        if (session !== undefined && !/^s_[a-z0-9]+$/.test(session)) throw new ServiceError(400, "invalid_value", `session ${session} is not a session id`);
        const limit = Number(url.searchParams.get("limit") ?? "50");
        if (!Number.isInteger(limit) || limit < 1 || limit > 1000) throw new ServiceError(400, "invalid_value", "limit is an integer from 1 to 1000");
        sendJson(response, 200, { entries: await vault.audit(client, session, limit) });
      },
    },
    {
      method: "GET",
      pattern: /^\/api\/vault\/items$/,
      handler: async ({ response, client }) => sendJson(response, 200, await vault.items(client)),
    },
    {
      method: "POST",
      pattern: /^\/api\/vault\/lock$/,
      handler: async ({ response, client }) => sendJson(response, 200, await vault.lock(client)),
    },
    {
      method: "GET",
      pattern: /^\/api\/recordings$/,
      handler: async ({ response }) => sendJson(response, 200, { recordings: recordings.list() }),
    },
    {
      method: "GET",
      pattern: /^\/api\/recordings\/(s_[a-z0-9]+)$/,
      handler: async ({ response }, [id]) => {
        const value = recordings.read(id ?? "");
        if (value === undefined) throw new ServiceError(404, "recording_not_found", `no recording ${id ?? ""}`);
        sendJson(response, 200, value);
      },
    },
    {
      method: "GET",
      pattern: /^\/api\/recordings\/(s_[a-z0-9]+)\/files\/(.+)$/,
      handler: async (context, [id, name]) => {
        const file = recordings.file(id ?? "", decodeURIComponent(name ?? ""));
        if (file === undefined) throw new ServiceError(404, "file_not_found", `recording ${id ?? ""} has no file ${name ?? ""}`);
        serveFile(context, file, context.url.searchParams.get("download") === "1");
      },
    },
  ];

  const servePublic = (context: Context): boolean => {
    const { url, request, response } = context;
    if (url.pathname === "/login" && request.method === "GET") {
      serveFile(context, path.join(deps.webDir, "login.html"), false);
      return true;
    }
    if (url.pathname === "/login" && request.method === "POST") {
      void readBody(request, 4096).then((text) => {
        const token = new URLSearchParams(text).get("token") ?? "";
        const client = auth.matchToken(token);
        if (client === undefined) {
          setTimeout(() => {
            response.writeHead(303, { location: "/login?failed=1" });
            response.end();
          }, 500);
          return;
        }
        response.writeHead(303, { location: "/", "set-cookie": auth.createCookie(client) });
        response.end();
      }, (error: unknown) => sendError(response, 413, "body_too_large", error instanceof Error ? error.message : String(error)));
      return true;
    }
    if (url.pathname.startsWith("/assets/") && request.method === "GET") {
      const file = path.join(deps.webDir, path.normalize(url.pathname).replace(/^\/+/, ""));
      if (!file.startsWith(path.join(deps.webDir, "assets")) || !fs.existsSync(file)) return false;
      serveFile(context, file, false);
      return true;
    }
    return false;
  };

  const server = http.createServer((request, response) => {
    for (const [name, value] of Object.entries(securityHeaders)) response.setHeader(name, value);
    const url = new URL(request.url ?? "/", "http://cloakd");
    const client = auth.identify(request);
    const context: Context = { request, response, url, client: client ?? "" };
    if (servePublic(context)) return;
    if (client === undefined) {
      if (url.pathname.startsWith("/api/")) sendError(response, 401, "unauthorized", "missing or unknown bearer token");
      else {
        response.writeHead(303, { location: "/login" });
        response.end();
      }
      return;
    }
    if (url.pathname === "/logout" && request.method === "POST") {
      response.writeHead(303, { location: "/login", "set-cookie": auth.clearCookie(request) });
      response.end();
      return;
    }
    if (!url.pathname.startsWith("/api/")) {
      if (request.method !== "GET" || (url.pathname !== "/" && url.pathname !== "/index.html")) {
        sendError(response, 404, "not_found", `no page ${url.pathname}`);
        return;
      }
      serveFile(context, path.join(deps.webDir, "index.html"), false);
      return;
    }
    const methodMatches = routes.filter((route) => route.pattern.test(url.pathname));
    const route = methodMatches.find((candidate) => candidate.method === request.method);
    if (route === undefined) {
      if (methodMatches.length > 0) sendError(response, 405, "method_not_allowed", `${request.method ?? ""} is not allowed on ${url.pathname}`);
      else sendError(response, 404, "not_found", `no route ${url.pathname}`);
      return;
    }
    const params = route.pattern.exec(url.pathname)?.slice(1) ?? [];
    route.handler(context, params).catch((error: unknown) => {
      if (error instanceof ServiceError) {
        sendError(response, error.status, error.reason, error.message);
        return;
      }
      const message = error instanceof Error ? error.message : String(error);
      console.error(`${request.method ?? ""} ${url.pathname} failed: ${error instanceof Error ? (error.stack ?? message) : message}`);
      sendError(response, 500, "internal", message);
    });
  });

  const sockets = new WebSocketServer({ noServer: true, maxPayload: 65536 });
  server.on("upgrade", (request, socket, head) => {
    const url = new URL(request.url ?? "/", "http://cloakd");
    const match = /^\/api\/sessions\/(s_[a-z0-9]+)\/live$/.exec(url.pathname);
    const reject = (status: number, text: string) => {
      socket.end(`HTTP/1.1 ${status} ${text}\r\nconnection: close\r\ncontent-length: 0\r\n\r\n`);
    };
    if (auth.identify(request) === undefined) return reject(401, "Unauthorized");
    const origin = request.headers.origin;
    if (origin !== undefined && URL.parse(origin)?.host !== request.headers.host) return reject(403, "Forbidden");
    if (match?.[1] === undefined) return reject(404, "Not Found");
    const profile = url.searchParams.get("profile") === "thumb" ? "thumb" : "full";
    const session = sessions.find(match[1]);
    if (session === undefined) return reject(404, "Not Found");
    sockets.handleUpgrade(request, socket, head, (ws) => liveView.connect(session, ws, profile));
  });

  return server;
}
