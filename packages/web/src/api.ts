import {
  errorBody,
  manifest,
  recordingList,
  sessionList,
  sessionRecord,
  vaultApprovalList,
  vaultAuditList,
  vaultConfirmResult,
  vaultLockResult,
  vaultStatusRecord,
} from "@cloak/server/protocol";
import { z } from "zod";

async function call<T>(method: string, path: string, schema: z.ZodType<T>, body?: unknown): Promise<T> {
  const response = await fetch(path, {
    method,
    credentials: "same-origin",
    headers: body === undefined ? {} : { "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  if (response.status === 401) {
    location.assign("/login");
    throw new Error("signed out");
  }
  const data: unknown = await response.json();
  if (!response.ok) {
    const parsed = errorBody.safeParse(data);
    throw new Error(parsed.success ? parsed.data.error.message : `${method} ${path} failed with ${response.status}`);
  }
  return schema.parse(data);
}

export const api = {
  sessions: () => call("GET", "/api/sessions", sessionList).then((value) => value.sessions),
  session: (id: string) => call("GET", `/api/sessions/${id}`, sessionRecord),
  createSession: () => call("POST", "/api/sessions", sessionRecord, {}),
  stopSession: (id: string) => call("POST", `/api/sessions/${id}/stop`, z.object({ outcome: z.string(), session: sessionRecord })),
  recordings: () => call("GET", "/api/recordings", recordingList).then((value) => value.recordings),
  recording: (id: string) => call("GET", `/api/recordings/${id}`, manifest),
  vaultStatus: () => call("GET", "/api/vault/status", vaultStatusRecord),
  vaultApprovals: () => call("GET", "/api/vault/approvals", vaultApprovalList).then((value) => value.approvals),
  vaultAudit: () => call("GET", "/api/vault/audit?limit=50", vaultAuditList).then((value) => value.entries),
  confirmAsk: (id: string, approve: boolean) => call("POST", `/api/vault/approvals/${id}/confirm`, vaultConfirmResult, { approve }),
  lockVault: () => call("POST", "/api/vault/lock", vaultLockResult),
};

export function fileUrl(id: string, name: string, download = false): string {
  return `/api/recordings/${id}/files/${name.split("/").map(encodeURIComponent).join("/")}${download ? "?download=1" : ""}`;
}

export function liveSocketUrl(id: string, profile: "full" | "thumb"): string {
  return `${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/api/sessions/${id}/live?profile=${profile}`;
}
