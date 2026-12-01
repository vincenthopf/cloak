import type { CreateSessionBody, LogEntry, Manifest, SessionRecord } from "@cloak/server/protocol";
import { api, fileUrl } from "./api.ts";
import { clock, dateTime, h, length, relative, size } from "./dom.ts";
import { attachInput, attachMobileKeyboard, LiveConnection } from "./live.ts";

export type View = { element: HTMLElement; dispose: () => void };

type IdentityOption = NonNullable<CreateSessionBody["identity"]>;

const identityOptions: Array<{ value: IdentityOption; label: string }> = [
  { value: "macos-chrome", label: "macOS Chrome" },
  { value: "iphone-safari", label: "iPhone Safari" },
  { value: "linux-desktop", label: "Linux Desktop" },
];

function stateLabel(session: SessionRecord): HTMLElement {
  const human = session.control !== null;
  const text = session.state === "running" ? (human ? "human in control" : "live") : session.state;
  return h("span", { class: `state state-${session.state}${human ? " state-human" : ""}` }, text);
}

function shortUrl(url: string): string {
  if (url === "" || url === "about:blank") return "about:blank";
  const parsed = URL.parse(url);
  return parsed === null ? url : `${parsed.host}${parsed.pathname === "/" ? "" : parsed.pathname}`;
}

function errorLine(error: unknown): HTMLElement {
  return h("p", { class: "error", role: "alert" }, error instanceof Error ? error.message : String(error));
}

export function sessionsView(): View {
  const grid = h("div", { class: "grid" });
  const status = h("p", { class: "muted count" });
  const notice = h("div");
  const cards = new Map<string, { element: HTMLElement; key: string; live: LiveConnection | undefined }>();
  const identitySelect = h(
    "select",
    { class: "select", "aria-label": "Device identity" },
    ...identityOptions.map((item) => h("option", { value: item.value }, item.label)),
  );
  const create = h("button", { class: "button primary", type: "button" }, "New session");
  create.addEventListener("click", () => {
    create.setAttribute("disabled", "");
    notice.replaceChildren();
    api
      .createSession({ identity: identitySelect.value as IdentityOption })
      .then((session) => location.assign(`#/sessions/${session.id}`))
      .catch((error: unknown) => notice.replaceChildren(errorLine(error)))
      .finally(() => create.removeAttribute("disabled"));
  });

  const card = (session: SessionRecord) => {
    const canvas = h("canvas", { class: "thumb-canvas", width: String(session.viewport.width), height: String(session.viewport.height), "aria-hidden": "true" });
    const frame = h(
      "div",
      { class: "thumb" },
      canvas,
      session.state === "running" ? null : h("span", { class: "thumb-note" }, session.record ? "recording saved" : "not recorded"),
    );
    const meta = [session.identity, shortUrl(session.url), relative(session.createdAt)].join(" · ");
    const element = h(
      "a",
      { class: "card", href: session.state === "running" || !session.record ? `#/sessions/${session.id}` : `#/recordings/${session.id}` },
      frame,
      h(
        "div",
        { class: "card-body" },
        h("div", { class: "card-row" }, h("span", { class: "mono" }, session.id), stateLabel(session)),
        h("p", { class: "card-title" }, session.title === "" ? shortUrl(session.url) : session.title),
        h("p", { class: "card-meta mono" }, meta),
      ),
    );
    const live = session.state === "running" ? new LiveConnection(session.id, "thumb", canvas) : undefined;
    return { element, live };
  };

  const refresh = async () => {
    const sessions = await api.sessions();
    const running = sessions.filter((session) => session.state === "running").length;
    status.textContent = sessions.length === 0 ? "" : `${running} running · ${sessions.length} total`;
    const seen = new Set<string>();
    const ordered: HTMLElement[] = [];
    for (const session of sessions) {
      seen.add(session.id);
      const key = `${session.state}|${session.title}|${session.url}|${session.identity}|${session.control === null}`;
      const existing = cards.get(session.id);
      if (existing !== undefined && existing.key === key) {
        ordered.push(existing.element);
        continue;
      }
      existing?.live?.close();
      const made = card(session);
      cards.set(session.id, { ...made, key });
      ordered.push(made.element);
    }
    for (const [id, entry] of cards) {
      if (seen.has(id)) continue;
      entry.live?.close();
      cards.delete(id);
    }
    if (sessions.length === 0) {
      grid.replaceChildren(h("div", { class: "empty" }, h("p", {}, "No sessions yet."), h("p", { class: "muted" }, "Create one here or with "), h("code", {}, "cloak sessions create")));
      return;
    }
    grid.replaceChildren(...ordered);
  };

  const controls = h("div", { class: "actions" }, identitySelect, create);
  const element = h("section", { class: "page" }, h("header", { class: "page-head" }, h("div", {}, h("h1", {}, "Sessions"), status), controls), notice, grid);
  const tick = () => refresh().catch((error: unknown) => notice.replaceChildren(errorLine(error)));
  void tick();
  const timer = window.setInterval(tick, 3000);
  return {
    element,
    dispose: () => {
      window.clearInterval(timer);
      for (const entry of cards.values()) entry.live?.close();
    },
  };
}

export function sessionView(id: string): View {
  const canvas = h("canvas", { class: "live-canvas", tabindex: "0", "aria-label": "Live view of the session" });
  const stage = h("div", { class: "stage" }, canvas);
  const title = h("h1", { class: "mono" }, id);
  const badge = h("span");
  const url = h("p", { class: "url mono" });
  const details = h("p", { class: "muted session-meta mono" });
  const hint = h("p", { class: "muted control-hint" });
  const keyboardButton = h("button", { class: "button", type: "button", hidden: true }, "Keyboard");
  const takeButton = h("button", { class: "button primary", type: "button" }, "Take over");
  const stopButton = h("button", { class: "button", type: "button" }, "Stop session");
  const relayLabel = h("label", { class: "sr-only", for: "live-keyboard-relay" }, "Type into remote page");
  const relayInput = h("input", {
    id: "live-keyboard-relay",
    class: "relay-input",
    type: "text",
    placeholder: "Tap here to type or paste into the page…",
    autocomplete: "off",
    autocorrect: "off",
    autocapitalize: "off",
    spellcheck: "false",
    enterkeyhint: "send",
  });
  const quickKeys: Array<{ label: string; key: string }> = [
    { label: "Enter", key: "Enter" },
    { label: "Backspace", key: "Backspace" },
    { label: "Tab", key: "Tab" },
    { label: "Esc", key: "Escape" },
  ];
  const keyButtons = quickKeys.map((item) => {
    const button = h("button", { class: "button key-btn", type: "button" }, item.label);
    button.addEventListener("click", () => {
      if (!holding()) return;
      connection.send({ type: "key", kind: "down", key: item.key });
      connection.send({ type: "key", kind: "up", key: item.key });
    });
    return button;
  });
  const takeoverBar = h(
    "div",
    { class: "takeover-bar", hidden: true },
    relayLabel,
    relayInput,
    h("div", { class: "key-row" }, ...keyButtons),
  );
  const log = h("ol", { class: "log" });
  const notice = h("div");
  let viewer = "";
  let current: SessionRecord | undefined;

  const holding = () => current?.control !== null && current?.control?.holder === viewer;

  const addLog = (entry: LogEntry) => {
    log.append(h("li", { class: `log-${entry.kind}` }, h("time", { class: "mono", datetime: entry.at }, clock(entry.at)), h("span", {}, entry.text)));
    log.scrollTop = log.scrollHeight;
  };

  const render = (session: SessionRecord) => {
    current = session;
    badge.replaceChildren(stateLabel(session));
    url.textContent = session.url === "" ? "about:blank" : session.url;
    const meta = [
      session.identity,
      `${session.viewport.width}×${session.viewport.height}`,
      ...(session.profile === null ? [] : [`profile:${session.profile}`]),
      ...(session.human === "off" ? [] : [`human:${session.human}`]),
      ...(session.paceMs === 0 ? [] : [`pace:${session.paceMs}ms`]),
    ];
    details.textContent = meta.join(" · ");
    if (session.state !== "running") {
      takeButton.hidden = true;
      stopButton.hidden = true;
      keyboardButton.hidden = true;
      takeoverBar.hidden = true;
      hint.replaceChildren(
        `This session is ${session.state}. `,
        session.record ? h("a", { href: `#/recordings/${session.id}` }, "Open the recording") : "It was not recorded.",
      );
      stage.classList.remove("in-control");
      return;
    }
    if (canvas.width === 300 && canvas.height === 150) {
      canvas.width = session.viewport.width;
      canvas.height = session.viewport.height;
    }
    const mine = holding();
    const other = session.control !== null && !mine;
    takeButton.hidden = false;
    takeButton.textContent = mine ? "Hand back" : "Take over";
    takeButton.toggleAttribute("disabled", other);
    keyboardButton.hidden = !mine;
    takeoverBar.hidden = !mine;
    stage.classList.toggle("in-control", mine);
    hint.textContent = mine
      ? "You have control. Tap the page to focus a field, then type directly or use the keyboard bar below."
      : other
        ? "Another viewer has control."
        : "The agent has control. Take over to use the page yourself.";
  };

  const connection = new LiveConnection(id, "full", canvas, {
    onMessage: (message) => {
      if (message.type === "hello") {
        viewer = message.viewer;
        log.replaceChildren();
        for (const entry of message.log) addLog(entry);
        render(message.session);
      } else if (message.type === "session") render(message.session);
      else if (message.type === "log") addLog(message.entry);
      else notice.replaceChildren(errorLine(message.message));
    },
    onClose: () => {
      api.session(id).then(render, (error: unknown) => notice.replaceChildren(errorLine(error)));
    },
  });
  const detachInput = attachInput(canvas, connection, holding);
  const detachMobile = attachMobileKeyboard(relayInput, connection, holding);

  keyboardButton.addEventListener("click", () => {
    if (!holding()) return;
    relayInput.focus();
  });
  takeButton.addEventListener("click", () => {
    notice.replaceChildren();
    connection.send({ type: "control", action: holding() ? "release" : "take" });
    if (!holding()) canvas.focus();
  });
  stopButton.addEventListener("click", () => {
    stopButton.setAttribute("disabled", "");
    api.stopSession(id).then(
      (result) => render(result.session),
      (error: unknown) => {
        stopButton.removeAttribute("disabled");
        notice.replaceChildren(errorLine(error));
      },
    );
  });

  const element = h(
    "section",
    { class: "page" },
    h("a", { class: "back", href: "#/sessions" }, "Sessions"),
    h(
      "header",
      { class: "page-head" },
      h("div", { class: "head-text" }, h("div", { class: "title-row" }, title, badge), url, details),
      h("div", { class: "actions" }, keyboardButton, takeButton, stopButton),
    ),
    notice,
    h("div", { class: "session-layout" }, h("div", {}, stage, takeoverBar, hint), h("aside", { class: "panel" }, h("h2", {}, "Events"), log)),
  );
  return {
    element,
    dispose: () => {
      detachMobile();
      detachInput();
      connection.close();
    },
  };
}

export function recordingsView(): View {
  const body = h("div");
  const element = h("section", { class: "page" }, h("header", { class: "page-head" }, h("h1", {}, "Recordings")), body);
  api.recordings().then(
    (recordings) => {
      if (recordings.length === 0) {
        body.replaceChildren(h("div", { class: "empty" }, h("p", {}, "No recordings yet."), h("p", { class: "muted" }, "Sessions record video and a trace unless created with --no-record.")));
        return;
      }
      body.replaceChildren(
        h(
          "table",
          { class: "table" },
          h("thead", {}, h("tr", {}, h("th", {}, "Session"), h("th", { class: "hide-narrow" }, "Outcome"), h("th", {}, "Started"), h("th", {}, "Length"), h("th", { class: "hide-narrow" }, "Last page"), h("th", { class: "num" }, "Video"))),
          h(
            "tbody",
            {},
            ...recordings.map((recording) => {
              const video = recording.files.filter((file) => file.kind === "video").reduce((total, file) => total + file.bytes, 0);
              return h(
                "tr",
                {},
                h("td", {}, h("a", { class: "mono", href: `#/recordings/${recording.sessionId}` }, recording.sessionId)),
                h("td", { class: "hide-narrow" }, h("span", { class: `state state-${recording.outcome === "recording" ? "running" : recording.outcome}` }, recording.outcome)),
                h("td", {}, dateTime(recording.startedAt)),
                h("td", {}, length(recording.startedAt, recording.endedAt)),
                h("td", { class: "mono hide-narrow truncate" }, shortUrl(recording.urls.at(-1) ?? "")),
                h("td", { class: "num mono" }, video === 0 ? "–" : size(video)),
              );
            }),
          ),
        ),
      );
    },
    (error: unknown) => body.replaceChildren(errorLine(error)),
  );
  return { element, dispose: () => undefined };
}

function recordingDetail(recording: Manifest): HTMLElement {
  const videos = recording.files.filter((file) => file.kind === "video");
  const trace = recording.files.find((file) => file.kind === "trace");
  const downloads = recording.files.filter((file) => file.kind === "download");
  const player = h("video", { class: "player", controls: true, playsinline: true, preload: "metadata" });
  const pick = (name: string) => {
    player.src = fileUrl(recording.sessionId, name);
    for (const button of tabs.querySelectorAll("button")) button.classList.toggle("selected", button.dataset.name === name);
  };
  const tabs = h(
    "div",
    { class: "tabs" },
    ...videos.map((file, index) => {
      const button = h("button", { class: "tab", type: "button" }, `Tab ${index + 1}`);
      button.dataset.name = file.name;
      button.addEventListener("click", () => pick(file.name));
      return button;
    }),
  );
  if (videos[0] !== undefined) pick(videos[0].name);
  return h(
    "div",
    { class: "session-layout" },
    h(
      "div",
      {},
      recording.outcome === "recording"
        ? h("div", { class: "empty" }, h("p", {}, "This session is still running."), h("p", { class: "muted" }, "The video and trace are written when it stops."))
        : videos.length === 0
          ? h("div", { class: "empty" }, h("p", {}, "No video was saved."))
          : h("div", {}, player, videos.length > 1 ? tabs : null),
    ),
    h(
      "aside",
      { class: "panel" },
      h("h2", {}, "Recording"),
      h(
        "dl",
        { class: "facts" },
        h("dt", {}, "Outcome"),
        h("dd", {}, recording.outcome),
        h("dt", {}, "Started"),
        h("dd", {}, dateTime(recording.startedAt)),
        h("dt", {}, "Length"),
        h("dd", {}, length(recording.startedAt, recording.endedAt)),
        h("dt", {}, "Identity"),
        h("dd", { class: "mono" }, recording.identity),
        ...(recording.profile === null ? [] : [h("dt", {}, "Profile"), h("dd", { class: "mono" }, recording.profile)]),
        h("dt", {}, "Viewport"),
        h("dd", { class: "mono" }, `${recording.viewport.width}×${recording.viewport.height}`),
        h("dt", {}, "Browser"),
        h("dd", { class: "mono" }, `${recording.engine} ${recording.browserVersion}`),
      ),
      trace === undefined
        ? null
        : h(
            "div",
            { class: "trace" },
            h("a", { class: "button", href: fileUrl(recording.sessionId, trace.name, true) }, `Download trace · ${size(trace.bytes)}`),
            h("p", { class: "muted trace-hint" }, "Open with ", h("code", {}, "pnpm dlx playwright show-trace trace.zip")),
          ),
      downloads.length === 0
        ? null
        : h("div", {}, h("h2", {}, "Downloads"), h("ul", { class: "plain" }, ...downloads.map((file) => h("li", {}, h("a", { class: "mono", href: fileUrl(recording.sessionId, file.name, true) }, file.name.replace(/^downloads\//, "")))))),
      h("h2", {}, "Pages"),
      recording.urls.length === 0 ? h("p", { class: "muted" }, "No pages visited.") : h("ol", { class: "plain urls" }, ...recording.urls.map((url) => h("li", { class: "mono truncate", title: url }, url))),
    ),
  );
}

export function recordingView(id: string): View {
  const body = h("div");
  const element = h(
    "section",
    { class: "page" },
    h("a", { class: "back", href: "#/recordings" }, "Recordings"),
    h("header", { class: "page-head" }, h("h1", { class: "mono" }, id)),
    body,
  );
  api.recording(id).then(
    (recording) => body.replaceChildren(recordingDetail(recording)),
    (error: unknown) => body.replaceChildren(errorLine(error)),
  );
  return { element, dispose: () => undefined };
}
