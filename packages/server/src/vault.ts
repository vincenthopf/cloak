import crypto from "node:crypto";
import type { ElementHandle, Frame, Page } from "playwright-core";
import { z } from "zod";
import { BrokerClient, VaultError, type BrokerContext, type BrokerOp, type BrokerRequest, type BrokerResponse } from "./broker.ts";
import { ServiceError } from "./errors.ts";
import { detectLoginFields } from "./login-fields.ts";
import type { Secrets } from "./masking.ts";
import type { VaultApproval, VaultAuditEntry, VaultItem, VaultStatusRecord } from "./protocol.ts";

type Ask = {
  id: string;
  session: string;
  ref: string;
  title: string;
  site: string;
  purpose: string;
  createdAt: string;
  waiters: Array<(approve: boolean) => void>;
};

const service = (purpose: string): BrokerContext => ({ session: "cloakd", purpose });

function httpError(error: unknown): never {
  if (error instanceof VaultError) {
    const status = error.code === "broker_not_running" ? 503 : error.code === "timeout" ? 504 : 502;
    throw new ServiceError(status, error.code, `vault: ${error.message}`);
  }
  throw error;
}

export class VaultService {
  readonly broker: BrokerClient;
  private readonly asks = new Map<string, Ask>();

  constructor(socketPath: string | undefined, timeoutMs: number) {
    this.broker = new BrokerClient(socketPath, timeoutMs);
  }

  async status(client: string): Promise<VaultStatusRecord> {
    const status = await this.broker.call("status", {}, service(`cloak vault status by ${client}`)).catch(httpError);
    return {
      socket: this.broker.socketPath,
      locked: status.locked,
      windowEndsAt: status.windowEndsAt ?? null,
      pending: status.pending ?? null,
      account: status.account,
      server: status.server,
    };
  }

  async approvals(client: string): Promise<VaultApproval[]> {
    const { approvals, asks } = await this.broker.call("approvals.list", {}, service(`cloak vault approvals list by ${client}`)).catch(httpError);
    this.reconcileAsks(asks);
    const unlocks: VaultApproval[] = approvals.map((approval) => ({
      id: approval.requestId,
      kind: "unlock",
      session: approval.session,
      purpose: approval.purpose,
      phrase: approval.phrase,
      title: null,
      site: null,
      createdAt: approval.createdAt,
    }));
    return [...unlocks, ...[...this.asks.values()].map((ask) => this.askRecord(ask))].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  async audit(client: string, session: string | undefined, limit: number): Promise<VaultAuditEntry[]> {
    const { entries } = await this.broker
      .call("audit.list", { session: session ?? "", limit }, service(`cloak vault audit list by ${client}`))
      .catch(httpError);
    return entries.map((entry) => ({ ...entry, ref: entry.ref ?? null, title: entry.title ?? null, site: entry.site ?? null }));
  }

  async items(client: string): Promise<{ items: VaultItem[] } | { pending: { requestId: string; phrase: string } }> {
    return this.broker.call("items.list", {}, service(`cloak vault items list by ${client}`)).catch(httpError);
  }

  async lock(client: string): Promise<{ outcome: "locked" | "unchanged"; status: VaultStatusRecord }> {
    const before = await this.status(client);
    if (before.locked && before.pending === null) return { outcome: "unchanged", status: before };
    await this.broker.call("lock", {}, service(`cloak vault lock by ${client}`)).catch(httpError);
    return { outcome: "locked", status: await this.status(client) };
  }

  async confirm(id: string, approve: boolean, client: string): Promise<{ outcome: "approved" | "denied"; approval: VaultApproval }> {
    const ask = this.asks.get(id);
    if (ask === undefined) throw new ServiceError(404, "approval_not_found", `no pending confirmation ${id}; it was answered or its session stopped`);
    await this.broker
      .call("ask.confirm", { ref: ask.ref, approve }, { session: ask.session, purpose: `${approve ? "approved" : "denied"} in the cloak web UI by ${client}` })
      .catch(httpError);
    this.asks.delete(id);
    for (const waiter of ask.waiters.splice(0)) waiter(approve);
    return { outcome: approve ? "approved" : "denied", approval: this.askRecord(ask) };
  }

  request(input: Omit<Ask, "id" | "createdAt" | "waiters">): { id: string; decision: Promise<boolean>; cancel: () => void } {
    let ask = [...this.asks.values()].find((candidate) => candidate.session === input.session && candidate.ref === input.ref);
    if (ask === undefined) {
      ask = { ...input, id: `ask_${crypto.randomBytes(5).toString("hex")}`, createdAt: new Date().toISOString(), waiters: [] };
      this.asks.set(ask.id, ask);
    }
    const target = ask;
    let waiter: ((approve: boolean) => void) | undefined;
    const decision = new Promise<boolean>((resolve) => {
      waiter = resolve;
      target.waiters.push(resolve);
    });
    return {
      id: target.id,
      decision,
      cancel: () => {
        target.waiters = target.waiters.filter((candidate) => candidate !== waiter);
      },
    };
  }

  dropSession(session: string): void {
    for (const [id, ask] of this.asks) {
      if (ask.session !== session) continue;
      this.asks.delete(id);
      for (const waiter of ask.waiters.splice(0)) waiter(false);
    }
  }

  private reconcileAsks(records: BrokerResponse<"approvals.list">["asks"]): void {
    const keyOf = (session: string, ref: string) => `${session}\n${ref}`;
    const live = new Set(records.map((record) => keyOf(record.session, record.ref)));
    for (const [id, ask] of this.asks) {
      if (live.has(keyOf(ask.session, ask.ref))) continue;
      this.asks.delete(id);
      for (const waiter of ask.waiters.splice(0)) waiter(true);
    }
    for (const record of records) {
      const existing = [...this.asks.values()].find((ask) => ask.session === record.session && ask.ref === record.ref);
      if (existing !== undefined) {
        existing.title = record.title;
        existing.site = record.site;
        existing.purpose = record.purpose;
        existing.createdAt = record.createdAt;
        continue;
      }
      const id = `ask_${crypto.randomBytes(5).toString("hex")}`;
      this.asks.set(id, { ...record, id, waiters: [] });
    }
  }

  private askRecord(ask: Ask): VaultApproval {
    return { id: ask.id, kind: "ask", session: ask.session, purpose: ask.purpose, phrase: null, title: ask.title, site: ask.site, createdAt: ask.createdAt };
  }
}

export type VaultHost = {
  id: string;
  vaultUrl: string;
  secrets: Secrets;
  page(value: unknown): Page;
  event(text: string): void;
  status(text: string): void;
  deadline(): number;
  purpose(): string;
};

const fieldRef = z.string().regex(/^(f\d+)?e\d+$/, "field refs look like e12 or f1e3");
const loginRef = z.string().min(1).max(200);
const fillFields = z.object({ username: fieldRef.optional(), password: fieldRef.optional() }).strict();
const generateOptions = z
  .object({ kind: z.enum(["password", "passphrase"]).default("password"), length: z.number().int().min(12).max(128).optional(), words: z.number().int().min(3).max(20).optional() })
  .strict();
const saveOptions = z
  .object({
    title: z.string().min(1).max(200).optional(),
    username: z.string().min(1).max(500),
    generatedRef: z.string().min(1).max(200).optional(),
    passwordField: fieldRef.optional(),
    notes: z.string().max(5000).optional(),
  })
  .strict()
  .refine((value) => value.generatedRef === undefined || value.passwordField === undefined, "pass generatedRef or passwordField, not both");

function parse<T>(schema: z.ZodType<T>, value: unknown, what: string): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new TypeError(`${what}: ${parsed.error.issues.map((issue) => `${issue.path.join(".") || "value"} ${issue.message}`).join("; ")}`);
  return parsed.data;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, Math.max(0, ms)));

const refusals: Record<string, string> = {
  "policy-never": "the item's policy is never",
  "domain-mismatch": "the item does not match this site",
  denied: "the request was denied",
  expired: "the approval expired",
};

type Gated<T> = T | { pending: { requestId: string; phrase: string } } | { refused: string } | { confirm: { ref: string; title: string; site: string } };

export function createVault(vault: VaultService, host: VaultHost) {
  const context = (): BrokerContext => ({ session: host.id, purpose: host.purpose() });

  const call = async <K extends BrokerOp>(op: K, extra: BrokerRequest<K>): Promise<BrokerResponse<K>> => {
    try {
      return await vault.broker.call(op, extra, context());
    } catch (error) {
      if (error instanceof VaultError) host.event(`vault: ${error.message}`);
      throw error;
    }
  };

  const waitForUnlock = async (pending: { requestId: string; phrase: string }) => {
    const line = `vault: approval requested · ${pending.phrase} · approve in the Bitwarden app (Agents account)`;
    host.event(line);
    host.status(line);
    while (Date.now() + 1500 < host.deadline()) {
      await sleep(1500);
      const status = await call("status", {});
      if (!status.locked || status.pending?.requestId !== pending.requestId) return;
    }
    throw new VaultError("approval_pending", `approval still pending · ${pending.phrase} · approve in the Bitwarden app (Agents account), then call the same vault method again`);
  };

  const waitForConfirm = async (ask: { ref: string; title: string; site: string }) => {
    const request = vault.request({ session: host.id, ref: ask.ref, title: ask.title, site: ask.site, purpose: host.purpose() });
    const line = `vault: confirmation needed for ${ask.title} (${ask.site}) · approve or deny in the cloak web UI: ${host.vaultUrl}`;
    host.event(line);
    host.status(line);
    const timeout = sleep(host.deadline() - Date.now()).then(() => "timeout" as const);
    const outcome = await Promise.race([request.decision, timeout]);
    if (outcome === "timeout") {
      request.cancel();
      throw new VaultError("confirmation_pending", `confirmation for ${ask.title} still pending · approve or deny it in the cloak web UI, then call the same vault method again`);
    }
    host.event(`vault: ${ask.title} ${outcome ? "approved" : "denied"} in the web UI`);
  };

  const gated = async <T extends object>(run: () => Promise<Gated<T>>, what: string): Promise<T> => {
    for (;;) {
      const result = await run();
      if ("pending" in result) {
        await waitForUnlock(result.pending);
        continue;
      }
      if ("confirm" in result) {
        await waitForConfirm(result.confirm);
        continue;
      }
      if ("refused" in result) {
        const reason = refusals[result.refused] ?? result.refused;
        host.event(`vault: refused ${what} · ${result.refused}`);
        throw new VaultError(result.refused, `refused ${what}: ${reason}`);
      }
      return result;
    }
  };

  const field = async (page: Page, ref: string): Promise<ElementHandle> => {
    const handle = await page.getByRef(ref).elementHandle({ timeout: 5000 }).catch(() => null);
    if (handle === null) throw new VaultError("field_not_found", `no field ${ref} on the page; take a new snapshot for current refs`);
    return handle;
  };

  const detect = async (page: Page) => {
    const frames: Frame[] = [page.mainFrame(), ...page.frames().filter((frame) => frame !== page.mainFrame())];
    for (const frame of frames) {
      const found = await frame.evaluateHandle(detectLoginFields).catch(() => undefined);
      if (found === undefined) continue;
      const element = async (name: string) => (await found.getProperty(name)).asElement();
      const username = await element("username");
      const password = await element("password");
      const otp = await element("otp");
      const list = await found.getProperty("newPasswords");
      const newPasswords: ElementHandle[] = [];
      for (const property of (await list.getProperties()).values()) {
        const item = property.asElement();
        if (item !== null) newPasswords.push(item);
      }
      if (username !== null || password !== null || otp !== null || newPasswords.length > 0) return { username, password, otp, newPasswords };
    }
    return { username: null, password: null, otp: null, newPasswords: [] };
  };

  const type = async (handle: ElementHandle, value: string, secret: boolean) => {
    if (secret) {
      host.secrets.add(value);
      await handle.evaluate((element) => {
        if (element instanceof HTMLElement) element.style.setProperty("-webkit-text-security", "disc", "important");
      });
      await host.secrets.tag(handle);
    }
    await handle.fill(value);
  };

  const site = (page: Page) => URL.parse(page.url())?.host ?? page.url();

  return {
    async status() {
      const status = await call("status", {});
      return { locked: status.locked, windowEndsAt: status.windowEndsAt ?? null, pending: status.pending === undefined ? null : { phrase: status.pending.phrase, createdAt: status.pending.createdAt }, account: status.account };
    },

    async logins(target: unknown) {
      const page = host.page(target);
      const result = await gated(() => call("logins.match", { url: page.url() }), `logins for ${site(page)}`);
      return result.logins.map((login) => ({ ref: login.ref, title: login.title, username: login.username, policy: login.policy, hasTotp: login.hasTotp }));
    },

    async fill(target: unknown, ref: unknown, fields?: unknown) {
      const page = host.page(target);
      const item = parse(loginRef, ref, "vault.fill ref");
      const chosen = parse(fillFields, fields ?? {}, "vault.fill fields");
      const detected = chosen.username === undefined || chosen.password === undefined ? await detect(page) : undefined;
      const usernameField = chosen.username === undefined ? (detected?.username ?? null) : await field(page, chosen.username);
      const passwordField = chosen.password === undefined ? (detected?.password ?? detected?.newPasswords[0] ?? null) : await field(page, chosen.password);
      if (usernameField === null && passwordField === null) {
        host.event(`vault: no login fields found for ${item} on ${site(page)}`);
        throw new VaultError("fields_not_found", `no username or password field found on ${site(page)}; pass them as vault.fill(page, ref, { username: 'e12', password: 'e14' })`);
      }
      const payload = await gated(() => call("fill.payload", { ref: item, url: page.url() }), item);
      const filled: string[] = [];
      if (payload.fields.username !== undefined && usernameField !== null) {
        await type(usernameField, payload.fields.username, false);
        filled.push("username");
      }
      if (payload.fields.password !== undefined && passwordField !== null) {
        await type(passwordField, payload.fields.password, true);
        filled.push("password");
      }
      if (filled.length === 0) throw new VaultError("fields_not_found", `the broker sent no value for the fields found on ${site(page)}`);
      host.event(`vault: filled ${item} on ${site(page)} (${filled.join(", ")})`);
      return { ref: item, filled };
    },

    async totp(target: unknown, ref: unknown, fieldRefValue?: unknown) {
      const page = host.page(target);
      const item = parse(loginRef, ref, "vault.totp ref");
      const chosen = fieldRefValue === undefined ? undefined : parse(fieldRef, fieldRefValue, "vault.totp field ref");
      const codeField = chosen === undefined ? (await detect(page)).otp : await field(page, chosen);
      if (codeField === null) {
        host.event(`vault: no code field found for ${item} on ${site(page)}`);
        throw new VaultError("fields_not_found", `no one-time code field found on ${site(page)}; pass it as vault.totp(page, ref, 'e20')`);
      }
      const payload = await gated(() => call("totp.payload", { ref: item, url: page.url() }), item);
      await type(codeField, payload.code, true);
      host.event(`vault: filled ${item} on ${site(page)} (one-time code, ${payload.expiresIn} s left)`);
      return { ref: item, filled: ["totp"], expiresIn: payload.expiresIn };
    },

    async generate(options?: unknown) {
      const chosen = parse(generateOptions, options ?? {}, "vault.generate options");
      const { generatedRef } = await call("generate", {
        kind: chosen.kind,
        ...(chosen.length === undefined ? {} : { length: chosen.length }),
        ...(chosen.words === undefined ? {} : { words: chosen.words }),
      });
      host.event(`vault: generated ${chosen.kind} ${generatedRef}`);
      return generatedRef;
    },

    async fillGenerated(target: unknown, fieldRefValue: unknown, generatedRef: unknown) {
      const page = host.page(target);
      const chosen = parse(fieldRef, fieldRefValue, "vault.fillGenerated field ref");
      const generated = parse(loginRef, generatedRef, "vault.fillGenerated generatedRef");
      let value = host.secrets.recall(generated);
      if (value === undefined) {
        value = (await call("generated.payload", { generatedRef: generated })).value;
        host.secrets.remember(generated, value);
      }
      await type(await field(page, chosen), value, true);
      host.event(`vault: filled ${generated} into ${chosen} on ${site(page)}`);
      return { generatedRef: generated, filled: [chosen] };
    },

    async save(target: unknown, options: unknown) {
      const page = host.page(target);
      const chosen = parse(saveOptions, options, "vault.save options");
      const title = chosen.title ?? site(page);
      let secret: { password: string } | { generatedRef: string } | Record<string, never> = {};
      if (chosen.generatedRef !== undefined) {
        const typed = host.secrets.recall(chosen.generatedRef);
        secret = typed === undefined ? { generatedRef: chosen.generatedRef } : { password: typed };
      } else if (chosen.passwordField !== undefined) {
        const password = await (await field(page, chosen.passwordField)).inputValue();
        if (password === "") throw new VaultError("empty_field", `field ${chosen.passwordField} is empty; nothing to save as the password`);
        host.secrets.add(password);
        secret = { password };
      }
      const request = { url: page.url(), title, username: chosen.username, ...secret, ...(chosen.notes === undefined ? {} : { notes: chosen.notes }) };
      const saved = await gated(() => call("save", request), `save of ${title}`);
      host.event(`vault: saved ${title} as ${saved.ref} (${saved.created ? "created" : "updated"})`);
      return { ref: saved.ref, created: saved.created };
    },
  };
}
