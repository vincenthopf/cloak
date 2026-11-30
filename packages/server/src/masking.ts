import fs from "node:fs";
import util from "node:util";
import { strToU8, unzipSync, zipSync } from "fflate";
import type { ElementHandle, Frame, Page } from "playwright-core";

export const secretMark = "[secret]";

const minimumLength = 3;

function variants(value: string): string[] {
  const html = value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
  const uri = encodeURIComponent(value);
  return [value, JSON.stringify(value).slice(1, -1), util.inspect(value).slice(1, -1), html, uri, uri.replace(/%20/g, "+")];
}

type SecretField = { handle: ElementHandle; frame: Frame };

export class Secrets {
  private readonly values = new Set<string>();
  private patterns: string[] = [];
  private readonly generated = new Map<string, string>();
  private fields: SecretField[] = [];

  get empty(): boolean {
    return this.values.size === 0;
  }

  add(value: string): void {
    if (value.length < minimumLength || this.values.has(value)) return;
    this.values.add(value);
    const all = new Set([...this.patterns, ...variants(value)]);
    this.patterns = [...all].filter((pattern) => pattern.length >= minimumLength).sort((a, b) => b.length - a.length);
  }

  remember(generatedRef: string, value: string): void {
    this.add(value);
    this.generated.set(generatedRef, value);
  }

  recall(generatedRef: string): string | undefined {
    return this.generated.get(generatedRef);
  }

  async tag(handle: ElementHandle): Promise<void> {
    const frame = await handle.ownerFrame();
    if (frame === null) throw new Error("the field is not attached to a frame");
    this.fields.push({ handle, frame });
  }

  async fieldsOf(page: Page): Promise<SecretField[]> {
    const alive = await Promise.all(this.fields.map((field) => field.handle.evaluate((element) => element.isConnected).catch(() => false)));
    this.fields = this.fields.filter((_, index) => alive[index] === true);
    return this.fields.filter((field) => field.frame.page() === page);
  }

  redact(text: string): string {
    let result = text;
    for (const pattern of this.patterns) if (result.includes(pattern)) result = result.split(pattern).join(secretMark);
    return result;
  }

  redactBytes(bytes: Uint8Array): Uint8Array {
    if (this.patterns.length === 0) return bytes;
    let text: string;
    try {
      text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    } catch {
      return bytes;
    }
    const redacted = this.redact(text);
    return redacted === text ? bytes : strToU8(redacted);
  }
}

export function scrubArchive(file: string, secrets: Secrets): number {
  if (secrets.empty || !fs.existsSync(file)) return 0;
  const entries: Record<string, Uint8Array> = {};
  let changed = 0;
  for (const [name, bytes] of Object.entries(unzipSync(fs.readFileSync(file)))) {
    const scrubbed = secrets.redactBytes(bytes);
    if (scrubbed !== bytes) changed += 1;
    entries[name] = scrubbed;
  }
  if (changed > 0) {
    fs.writeFileSync(`${file}.tmp`, zipSync(entries, { level: 6 }));
    fs.renameSync(`${file}.tmp`, file);
  }
  return changed;
}

const evaluateMethods = new Set(["evaluate", "evaluateHandle", "evaluateAll", "$eval", "$$eval", "waitForFunction", "addInitScript"]);

function isPlain(value: object): boolean {
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === null || (typeof prototype === "object" && Object.getPrototypeOf(prototype) === null);
}

export class Membrane {
  private readonly proxies = new WeakMap<object, object>();
  private readonly targets = new WeakMap<object, object>();
  private readonly callbacks = new WeakMap<object, (...args: unknown[]) => unknown>();

  private readonly secrets: Secrets;

  constructor(secrets: Secrets) {
    this.secrets = secrets;
  }

  wrap(value: unknown, seen = new WeakMap<object, unknown>()): unknown {
    if (typeof value === "string") return this.secrets.redact(value);
    if (typeof value !== "object" || value === null) return value;
    if (seen.has(value)) return seen.get(value);
    if (value instanceof Promise) return value.then((resolved: unknown) => this.wrap(resolved), (error: unknown) => Promise.reject(this.wrapError(error)));
    if (value instanceof Uint8Array || value instanceof Date || value instanceof RegExp) return value;
    if (value instanceof Error) return this.wrapError(value);
    if (Array.isArray(value)) {
      const copy: unknown[] = [];
      seen.set(value, copy);
      for (const item of value) copy.push(this.wrap(item, seen));
      return copy;
    }
    if (isPlain(value)) {
      const copy: Record<string, unknown> = {};
      seen.set(value, copy);
      for (const [key, item] of Object.entries(value)) copy[key] = this.wrap(item, seen);
      return copy;
    }
    return this.proxy(value);
  }

  unwrap(value: unknown): unknown {
    if (typeof value !== "object" || value === null) return value;
    const target = this.targets.get(value);
    if (target !== undefined) return target;
    if (Array.isArray(value)) return value.map((item) => this.unwrap(item));
    if (isPlain(value)) return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, this.unwrap(item)]));
    return value;
  }

  private wrapError(error: unknown): unknown {
    if (!(error instanceof Error)) return this.wrap(error);
    error.message = this.secrets.redact(error.message);
    if (error.stack !== undefined) error.stack = this.secrets.redact(error.stack);
    return error;
  }

  private argument(value: unknown, method: string): unknown {
    if (typeof value !== "function" || evaluateMethods.has(method)) return this.unwrap(value);
    let wrapped = this.callbacks.get(value);
    if (wrapped === undefined) {
      wrapped = (...args: unknown[]) => Reflect.apply(value, undefined, args.map((arg) => this.wrap(arg)));
      this.callbacks.set(value, wrapped);
    }
    return wrapped;
  }

  private proxy(target: object): object {
    const existing = this.proxies.get(target);
    if (existing !== undefined) return existing;
    const proxy = new Proxy(target, {
      get: (object, property) => {
        const value: unknown = Reflect.get(object, property, object);
        if (typeof value !== "function") return this.wrap(value);
        const method = typeof property === "string" ? property : "";
        return (...args: unknown[]) => {
          let result: unknown;
          try {
            result = Reflect.apply(value, object, args.map((arg) => this.argument(arg, method)));
          } catch (error) {
            throw this.wrapError(error);
          }
          return this.wrap(result);
        };
      },
      set: (object, property, value: unknown) => Reflect.set(object, property, this.unwrap(value), object),
    });
    this.proxies.set(target, proxy);
    this.targets.set(proxy, target);
    return proxy;
  }
}
