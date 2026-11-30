import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { errorBody } from "@cloak/server/protocol";
import { z } from "zod";
import { CliError } from "./errors.ts";

export const clientConfigFile = path.join(os.homedir(), ".config", "cloak", "client.json");

const clientConfig = z.object({ url: z.url().optional(), tokenRef: z.string().optional() }).strict();

export type Resolved = { url: string; urlSource: string; tokenRef: string; tokenSource: string };

function expandHome(input: string): string {
  return input.startsWith("~/") ? path.join(os.homedir(), input.slice(2)) : input;
}

function readClientConfig(): z.infer<typeof clientConfig> {
  if (!fs.existsSync(clientConfigFile)) return {};
  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(clientConfigFile, "utf8"));
  } catch (error) {
    throw new CliError(1, "invalid_config", `${clientConfigFile} is not valid JSON: ${error instanceof Error ? error.message : String(error)}`);
  }
  const parsed = clientConfig.safeParse(raw);
  if (!parsed.success) throw new CliError(1, "invalid_config", `${clientConfigFile}: ${z.prettifyError(parsed.error)}`);
  return parsed.data;
}

export function resolve(): Resolved {
  const file = readClientConfig();
  const envUrl = process.env.CLOAK_URL;
  const envRef = process.env.CLOAK_TOKEN_REF;
  if (envUrl !== undefined && !z.url().safeParse(envUrl).success) throw new CliError(1, "invalid_env", `CLOAK_URL is not a URL: ${envUrl}`);
  const url = envUrl ?? file.url;
  const tokenRef = envRef ?? file.tokenRef;
  if (url === undefined) throw new CliError(1, "missing_config", `no server address: set CLOAK_URL or "url" in ${clientConfigFile}`);
  if (tokenRef === undefined) throw new CliError(1, "missing_config", `no token reference: set CLOAK_TOKEN_REF or "tokenRef" in ${clientConfigFile}`);
  return {
    url: url.replace(/\/$/, ""),
    urlSource: envUrl === undefined ? clientConfigFile : "CLOAK_URL",
    tokenRef,
    tokenSource: envRef === undefined ? clientConfigFile : "CLOAK_TOKEN_REF",
  };
}

export function readToken(ref: string): string {
  const match = /^([a-z]+):(.+)$/.exec(ref);
  if (match?.[1] === undefined || match[2] === undefined) throw new CliError(1, "invalid_token_ref", `token reference ${ref} is not <scheme>:<path>`);
  if (match[1] !== "file") throw new CliError(1, "invalid_token_ref", `token reference scheme ${match[1]} is not supported | supported: file`);
  const file = expandHome(match[2]);
  if (!fs.existsSync(file)) throw new CliError(1, "missing_token", `token file ${file} from ${ref} does not exist`);
  const token = fs.readFileSync(file, "utf8").trim();
  if (token === "") throw new CliError(1, "missing_token", `token file ${file} from ${ref} is empty`);
  return token;
}

export class Client {
  readonly resolved: Resolved;
  private readonly token: string;

  constructor() {
    this.resolved = resolve();
    this.token = readToken(this.resolved.tokenRef);
  }

  async request(method: string, route: string, body?: unknown): Promise<Response> {
    let response: Response;
    try {
      response = await fetch(`${this.resolved.url}${route}`, {
        method,
        headers: { authorization: `Bearer ${this.token}`, ...(body === undefined ? {} : { "content-type": "application/json" }) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    } catch (error) {
      const cause = error instanceof Error && error.cause instanceof Error ? error.cause.message : error instanceof Error ? error.message : String(error);
      throw new CliError(1, "unreachable", `cannot reach cloakd at ${this.resolved.url}: ${cause} | url from ${this.resolved.urlSource}`, { retryable: true });
    }
    if (response.status === 401) {
      throw new CliError(1, "unauthorized", `cloakd at ${this.resolved.url} rejected the token from ${this.resolved.tokenRef} | 401`);
    }
    if (!response.ok) {
      const text = await response.text();
      const parsed = errorBody.safeParse(safeJson(text));
      const message = parsed.success ? parsed.data.error.message : text.slice(0, 500);
      const reason = parsed.success ? parsed.data.error.reason : `http_${response.status}`;
      throw new CliError(1, reason, `${message} | ${response.status}`, { retryable: response.status === 503 });
    }
    return response;
  }

  async json<T>(method: string, route: string, schema: z.ZodType<T>, body?: unknown): Promise<T> {
    const response = await this.request(method, route, body);
    const parsed = schema.safeParse(await response.json());
    if (!parsed.success) throw new CliError(1, "bad_response", `cloakd sent an unexpected ${route} response: ${z.prettifyError(parsed.error)}`);
    return parsed.data;
  }
}

function safeJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}
