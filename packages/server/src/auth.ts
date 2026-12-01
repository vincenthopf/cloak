import crypto from "node:crypto";
import fs from "node:fs";
import type { IncomingMessage } from "node:http";

type TokenEntry = { name: string; digest: Buffer };

const cookieName = "cloak_session";

function digest(value: string): Buffer {
  return crypto.createHash("sha256").update(value).digest();
}

function secureFlag(request: IncomingMessage): string {
  return request.headers["x-forwarded-proto"] === "https" ? "; Secure" : "";
}

export class Auth {
  private readonly tokens: TokenEntry[];
  private readonly cookies = new Map<string, string>();

  constructor(tokensFile: string) {
    if (!fs.existsSync(tokensFile)) {
      throw new Error(`tokens file ${tokensFile} is missing. Add one line per client: "<name> <token>"`);
    }
    const mode = fs.statSync(tokensFile).mode & 0o077;
    if (mode !== 0) throw new Error(`tokens file ${tokensFile} is readable by group or others; run chmod 600 on it`);
    this.tokens = fs
      .readFileSync(tokensFile, "utf8")
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line !== "" && !line.startsWith("#"))
      .map((line, index) => {
        const parts = line.split(/\s+/);
        const [name, token] = parts;
        if (parts.length !== 2 || name === undefined || token === undefined || token.length < 24) {
          throw new Error(`tokens file ${tokensFile} line ${index + 1}: expected "<name> <token>" with a token of 24+ chars`);
        }
        return { name, digest: digest(token) };
      });
    if (this.tokens.length === 0) throw new Error(`tokens file ${tokensFile} has no tokens`);
  }

  get count(): number {
    return this.tokens.length;
  }

  matchToken(candidate: string): string | undefined {
    const candidateDigest = digest(candidate);
    let matched: string | undefined;
    for (const entry of this.tokens) {
      if (crypto.timingSafeEqual(entry.digest, candidateDigest) && matched === undefined) matched = entry.name;
    }
    return matched;
  }

  createCookie(clientName: string, request: IncomingMessage): string {
    const id = crypto.randomBytes(32).toString("base64url");
    this.cookies.set(id, clientName);
    return `${cookieName}=${id}; HttpOnly; SameSite=Lax; Path=/; Max-Age=2592000${secureFlag(request)}`;
  }

  clearCookie(request: IncomingMessage): string {
    const id = readCookie(request);
    if (id !== undefined) this.cookies.delete(id);
    return `${cookieName}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0${secureFlag(request)}`;
  }

  identify(request: IncomingMessage): string | undefined {
    const header = request.headers.authorization;
    if (header !== undefined) {
      const match = /^Bearer (\S+)$/.exec(header);
      return match?.[1] === undefined ? undefined : this.matchToken(match[1]);
    }
    const id = readCookie(request);
    return id === undefined ? undefined : this.cookies.get(id);
  }
}

function readCookie(request: IncomingMessage): string | undefined {
  const header = request.headers.cookie;
  if (header === undefined) return undefined;
  for (const part of header.split(";")) {
    const [key, value] = part.trim().split("=", 2);
    if (key === cookieName && value !== undefined && value !== "") return value;
  }
  return undefined;
}
