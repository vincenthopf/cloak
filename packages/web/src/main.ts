import "./zod-config.ts";
import "@fontsource-variable/geist";
import "@fontsource-variable/geist-mono";
import "./styles.css";
import { h } from "./dom.ts";
import { vaultView } from "./vault-view.ts";
import { recordingsView, recordingView, sessionsView, sessionView, type View } from "./views.ts";

const app = document.getElementById("app");
if (app === null) throw new Error("#app is missing");

const nav = h("nav", { class: "nav" });
const links = [
  { href: "#/sessions", label: "Sessions", match: /^#\/sessions/ },
  { href: "#/recordings", label: "Recordings", match: /^#\/recordings/ },
  { href: "#/vault", label: "Vault", match: /^#\/vault/ },
].map((link) => ({ ...link, element: h("a", { href: link.href }, link.label) }));
nav.append(...links.map((link) => link.element));
const logout = h("form", { method: "post", action: "/logout", class: "logout" }, h("button", { class: "link-button", type: "submit" }, "Sign out"));
const main = h("main");
app.append(h("header", { class: "top" }, h("a", { class: "wordmark", href: "#/sessions" }, "cloak"), nav, logout), main);

let current: View | undefined;

function route(): View {
  const hash = location.hash || "#/sessions";
  const session = /^#\/sessions\/(s_[a-z0-9]+)$/.exec(hash);
  if (session?.[1] !== undefined) return sessionView(session[1]);
  const recording = /^#\/recordings\/(s_[a-z0-9]+)$/.exec(hash);
  if (recording?.[1] !== undefined) return recordingView(recording[1]);
  if (hash.startsWith("#/recordings")) return recordingsView();
  if (hash.startsWith("#/vault")) return vaultView();
  return sessionsView();
}

function render(): void {
  current?.dispose();
  current = route();
  const hash = location.hash || "#/sessions";
  for (const link of links) {
    if (link.match.test(hash)) link.element.setAttribute("aria-current", "page");
    else link.element.removeAttribute("aria-current");
  }
  main.replaceChildren(current.element);
  window.scrollTo(0, 0);
}

window.addEventListener("hashchange", render);
render();
