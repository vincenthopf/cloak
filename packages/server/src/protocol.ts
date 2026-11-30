import { z } from "zod";

export const viewportRecord = z.object({ width: z.number().int(), height: z.number().int() });

export const sessionState = z.enum(["running", "stopped", "failed"]);

export const sessionRecord = z.object({
  id: z.string(),
  state: sessionState,
  createdAt: z.string(),
  stoppedAt: z.string().nullable(),
  viewport: viewportRecord,
  record: z.boolean(),
  url: z.string(),
  title: z.string(),
  tabs: z.number().int(),
  control: z.object({ holder: z.string(), since: z.string() }).nullable(),
  liveUrl: z.string(),
  failure: z.string().nullable(),
});
export type SessionRecord = z.infer<typeof sessionRecord>;

export const sessionList = z.object({ sessions: z.array(sessionRecord) });

export const createSessionBody = z
  .object({
    viewport: z.object({ width: z.number().int().min(200).max(7680), height: z.number().int().min(200).max(4320) }).optional(),
    record: z.boolean().optional(),
  })
  .strict();
export type CreateSessionBody = z.infer<typeof createSessionBody>;

export const runBody = z.object({ code: z.string().min(1).max(262144), purpose: z.string().min(1).max(500).optional() }).strict();

export const runLine = z.discriminatedUnion("type", [
  z.object({ type: z.literal("status"), message: z.string() }),
  z.object({
    type: z.literal("result"),
    ok: z.boolean(),
    output: z.string(),
    error: z.string().nullable(),
    durationMs: z.number(),
  }),
]);
export type RunLine = z.infer<typeof runLine>;

export const artifactFile = z.object({
  name: z.string(),
  kind: z.enum(["video", "trace", "download"]),
  bytes: z.number().int(),
});

export const manifest = z.object({
  version: z.literal(1),
  sessionId: z.string(),
  engine: z.literal("cloakbrowser"),
  browserVersion: z.string(),
  viewport: viewportRecord,
  record: z.boolean(),
  startedAt: z.string(),
  endedAt: z.string().nullable(),
  outcome: z.enum(["recording", "stopped", "failed"]),
  urls: z.array(z.string()),
  files: z.array(artifactFile),
});
export type Manifest = z.infer<typeof manifest>;

export const recordingList = z.object({ recordings: z.array(manifest) });

export const healthRecord = z.object({
  version: z.string(),
  client: z.string(),
  browser: z.object({ running: z.boolean(), version: z.string().nullable(), sessionsServed: z.number().int(), recycleAfter: z.number().int() }),
  memory: z.object({ availableMb: z.number().int(), floorMb: z.number().int() }),
  sessions: z.object({ running: z.number().int(), max: z.number().int() }),
});
export type HealthRecord = z.infer<typeof healthRecord>;

export const errorBody = z.object({ error: z.object({ reason: z.string(), message: z.string() }) });

export const logEntry = z.object({ at: z.string(), kind: z.enum(["event", "run", "control", "state", "navigation"]), text: z.string() });
export type LogEntry = z.infer<typeof logEntry>;

export const liveServerMessage = z.discriminatedUnion("type", [
  z.object({ type: z.literal("hello"), viewer: z.string(), session: sessionRecord, log: z.array(logEntry) }),
  z.object({ type: z.literal("session"), session: sessionRecord }),
  z.object({ type: z.literal("log"), entry: logEntry }),
  z.object({ type: z.literal("error"), message: z.string() }),
]);
export type LiveServerMessage = z.infer<typeof liveServerMessage>;

const button = z.enum(["left", "middle", "right"]);

export const liveClientMessage = z.discriminatedUnion("type", [
  z.object({ type: z.literal("control"), action: z.enum(["take", "release"]) }),
  z.object({
    type: z.literal("mouse"),
    kind: z.enum(["move", "down", "up"]),
    x: z.number().min(0).max(1),
    y: z.number().min(0).max(1),
    button: button.optional(),
  }),
  z.object({ type: z.literal("wheel"), x: z.number().min(0).max(1), y: z.number().min(0).max(1), deltaX: z.number(), deltaY: z.number() }),
  z.object({ type: z.literal("key"), kind: z.enum(["down", "up"]), key: z.string().min(1).max(32) }),
]);
export type LiveClientMessage = z.infer<typeof liveClientMessage>;

export const vaultStatusRecord = z.object({
  socket: z.string(),
  locked: z.boolean(),
  windowEndsAt: z.string().nullable(),
  pending: z.object({ requestId: z.string(), phrase: z.string(), createdAt: z.string() }).nullable(),
  account: z.string(),
  server: z.string(),
});
export type VaultStatusRecord = z.infer<typeof vaultStatusRecord>;

export const vaultApproval = z.object({
  id: z.string(),
  kind: z.enum(["unlock", "ask"]),
  session: z.string(),
  purpose: z.string(),
  phrase: z.string().nullable(),
  title: z.string().nullable(),
  site: z.string().nullable(),
  createdAt: z.string(),
});
export type VaultApproval = z.infer<typeof vaultApproval>;

export const vaultApprovalList = z.object({ approvals: z.array(vaultApproval) });

export const vaultAuditEntry = z.object({
  at: z.string(),
  session: z.string(),
  purpose: z.string(),
  op: z.string(),
  ref: z.string().nullable(),
  title: z.string().nullable(),
  site: z.string().nullable(),
  outcome: z.string(),
});
export type VaultAuditEntry = z.infer<typeof vaultAuditEntry>;

export const vaultAuditList = z.object({ entries: z.array(vaultAuditEntry) });

export const vaultItem = z.object({
  ref: z.string(),
  title: z.string(),
  username: z.string(),
  policy: z.enum(["session", "ask", "never"]),
  hasTotp: z.boolean(),
  uris: z.array(z.string()),
});
export type VaultItem = z.infer<typeof vaultItem>;

export const vaultItemList = z.union([z.object({ items: z.array(vaultItem) }), z.object({ pending: z.object({ requestId: z.string(), phrase: z.string() }) })]);

export const vaultLockResult = z.object({ outcome: z.enum(["locked", "unchanged"]), status: vaultStatusRecord });

export const vaultConfirmBody = z.object({ approve: z.boolean() }).strict();

export const vaultConfirmResult = z.object({ outcome: z.enum(["approved", "denied"]), approval: vaultApproval });
