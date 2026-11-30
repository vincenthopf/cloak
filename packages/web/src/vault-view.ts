import type { VaultApproval, VaultAuditEntry, VaultStatusRecord } from "@cloak/server/protocol";
import { api } from "./api.ts";
import { clock, h, relative } from "./dom.ts";
import type { View } from "./views.ts";

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function remaining(iso: string): string {
  const minutes = Math.max(0, Math.round((Date.parse(iso) - Date.now()) / 60000));
  return minutes < 1 ? "under a minute left" : `${minutes} min left`;
}

function sessionLink(session: string): HTMLElement | string {
  return /^s_[a-z0-9]+$/.test(session) ? h("a", { class: "mono", href: `#/sessions/${session}` }, session) : h("span", { class: "mono" }, session);
}

export function vaultView(): View {
  const state = h("div", { class: "vault-state" });
  const pending = h("div", { class: "approvals" });
  const audit = h("ol", { class: "log audit" });
  const notice = h("div");
  const lockButton = h("button", { class: "button", type: "button" }, "Lock now");
  let pendingKey: string | undefined;
  const busy = new Set<string>();

  const renderState = (status: VaultStatusRecord) => {
    const label = status.locked ? (status.pending === null ? "Locked" : "Locked, waiting for approval") : "Unlocked";
    state.replaceChildren(
      h("p", { class: `vault-lock ${status.locked ? "is-locked" : "is-open"}` }, label),
      h(
        "dl",
        { class: "facts" },
        h("dt", {}, "Window"),
        h("dd", {}, status.windowEndsAt === null ? "closed" : `ends ${clock(status.windowEndsAt)} · ${remaining(status.windowEndsAt)}`),
        h("dt", {}, "Account"),
        h("dd", {}, status.account),
        h("dt", {}, "Server"),
        h("dd", { class: "mono truncate" }, status.server),
      ),
    );
    lockButton.toggleAttribute("disabled", status.locked && status.pending === null);
  };

  const decide = (approval: VaultApproval, approve: boolean, row: HTMLElement) => {
    busy.add(approval.id);
    for (const button of row.querySelectorAll("button")) button.setAttribute("disabled", "");
    notice.replaceChildren();
    api.confirmAsk(approval.id, approve).then(
      () => {
        busy.delete(approval.id);
        void tick();
      },
      (error: unknown) => {
        busy.delete(approval.id);
        for (const button of row.querySelectorAll("button")) button.removeAttribute("disabled");
        notice.replaceChildren(h("p", { class: "error", role: "alert" }, errorText(error)));
      },
    );
  };

  const approvalRow = (approval: VaultApproval): HTMLElement => {
    const meta = h("p", { class: "muted approval-meta" }, approval.kind === "unlock" ? "Unlock request" : "Fill confirmation", " · ", sessionLink(approval.session), ` · ${relative(approval.createdAt)}`);
    const purpose = h("p", { class: "approval-purpose" }, approval.purpose);
    if (approval.kind === "unlock") {
      return h(
        "article",
        { class: "approval" },
        meta,
        h("p", { class: "phrase mono" }, approval.phrase ?? ""),
        h("p", { class: "approval-hint" }, "Approve in the Bitwarden app, Agents account. Check that the phone shows the same phrase."),
        purpose,
      );
    }
    const approve = h("button", { class: "button primary", type: "button" }, "Approve");
    const deny = h("button", { class: "button", type: "button" }, "Deny");
    const row = h(
      "article",
      { class: "approval" },
      meta,
      h("p", { class: "ask-title" }, approval.title ?? "", h("span", { class: "muted mono" }, ` ${approval.site ?? ""}`)),
      purpose,
      h("div", { class: "actions approval-actions" }, approve, deny),
    );
    approve.addEventListener("click", () => decide(approval, true, row));
    deny.addEventListener("click", () => decide(approval, false, row));
    return row;
  };

  const renderApprovals = (approvals: VaultApproval[]) => {
    const key = approvals.map((approval) => approval.id).join(",");
    if (key === pendingKey && busy.size === 0) return;
    pendingKey = key;
    if (approvals.length === 0) {
      pending.replaceChildren(h("p", { class: "muted quiet" }, "Nothing is waiting for you."));
      return;
    }
    pending.replaceChildren(...approvals.map(approvalRow));
  };

  const auditOk = (outcome: string) => outcome === "ok" || outcome.startsWith("ok,") || ["created", "updated", "confirmed", "approved", "unchanged"].includes(outcome);

  const renderAudit = (entries: VaultAuditEntry[]) => {
    if (entries.length === 0) {
      audit.replaceChildren(h("li", { class: "muted" }, h("span", {}, ""), h("span", {}, "No vault activity yet.")));
      return;
    }
    audit.replaceChildren(
      ...entries.map((entry) =>
        h(
          "li",
          { class: auditOk(entry.outcome) ? "" : "audit-flag" },
          h("time", { class: "mono", datetime: entry.at, title: entry.at }, clock(entry.at)),
          h(
            "span",
            {},
            h("span", { class: "mono" }, entry.op),
            entry.title === null && entry.site === null ? "" : ` ${entry.title ?? entry.site ?? ""}`,
            h("span", { class: "audit-outcome" }, entry.outcome),
            h("span", { class: "audit-session" }, sessionLink(entry.session)),
          ),
        ),
      ),
    );
  };

  let auditTick = 0;
  const tick = async () => {
    try {
      const [status, approvals] = await Promise.all([api.vaultStatus(), api.vaultApprovals()]);
      renderState(status);
      renderApprovals(approvals);
      if (auditTick % 3 === 0) renderAudit(await api.vaultAudit());
      auditTick += 1;
      if (notice.dataset.kind === "broker") notice.replaceChildren();
    } catch (error) {
      notice.dataset.kind = "broker";
      notice.replaceChildren(h("p", { class: "error", role: "alert" }, errorText(error)));
      state.replaceChildren(h("p", { class: "vault-lock is-locked" }, "Unavailable"));
    }
  };

  lockButton.addEventListener("click", () => {
    lockButton.setAttribute("disabled", "");
    api.lockVault().then(
      (result) => {
        renderState(result.status);
        auditTick = 0;
        void tick();
      },
      (error: unknown) => {
        lockButton.removeAttribute("disabled");
        notice.replaceChildren(h("p", { class: "error", role: "alert" }, errorText(error)));
      },
    );
  });

  const element = h(
    "section",
    { class: "page" },
    h("header", { class: "page-head" }, h("div", {}, h("h1", {}, "Vault"), h("p", { class: "muted count" }, "Agent logins from the Agents account. Values never leave cloakd.")), lockButton),
    notice,
    h("div", { class: "session-layout" }, h("div", {}, state, h("h2", {}, "Waiting for you"), pending), h("aside", { class: "panel" }, h("h2", {}, "Audit log"), audit)),
  );
  void tick();
  const timer = window.setInterval(() => void tick(), 2000);
  return { element, dispose: () => window.clearInterval(timer) };
}
