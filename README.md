# cloak

Self-hosted browser sessions for AI agents. One daemon per host (`cloakd`) runs a single
[CloakBrowser](https://github.com/CloakHQ/CloakBrowser) Chromium process and gives each session
its own isolated browser context. Agents drive sessions with Playwright-shaped JavaScript through
the `cloak` CLI. People watch, take over and replay sessions in the web UI.

v2 replaces the Python `cloak-browse` wrapper.

## What it does

- Sessions: one browser context each, with its own cookies, storage and viewport (1440x900 by default).
  Caps on concurrent sessions and on available memory, and the browser process is recycled after N sessions.
- `cloak run`: JavaScript with top-level await against `page`, in a per-session `node:vm` context
  whose variables persist between runs. 120 s and 32 KiB of output per run.
- Snapshots: `snapshot(page, opts)` prints Playwright's AI aria tree with `[ref=eN]` markers the first
  time, then a unified diff per scope. Refs work with `page.getByRef('e12')`.
- Events: popups, new tabs, downloads, dialogs and closed tabs appear as `[event]` lines in the next run.
- Recording: video (Playwright `recordVideo`) and a Playwright trace per session, with a JSON manifest.
- Web UI: sessions with live thumbnails, a live view (CDP screencast) with take-over and hand-back,
  and recordings with video playback and trace download.

## Layout

| Path | What |
|---|---|
| `packages/server` | `cloakd`: HTTP and WebSocket API, sessions, runner, snapshots, recording, live view |
| `packages/cli` | `cloak`: the agent CLI, compiled to one binary with bun |
| `packages/web` | the web UI (Vite, plain TypeScript), served by `cloakd` |

## Setup

Needs Node 22.18+, pnpm and bun.

```bash
pnpm install
pnpm --filter @cloak/web build
pnpm --filter @cloak/cli build          # writes packages/cli/dist/cloak
```

Configuration lives outside the repo in `~/.config/cloak/`:

```bash
mkdir -p ~/.config/cloak && chmod 700 ~/.config/cloak
umask 077
printf 'my-laptop %s\n' "$(openssl rand -hex 32)" > ~/.config/cloak/tokens
```

`~/.config/cloak/tokens` holds one `<client-name> <token>` line per client. `cloakd` compares
bearer tokens in constant time and refuses to start if the file is readable by others.

`~/.config/cloak/cloakd.json` is optional. Every key has a default:

```json
{
  "listen": { "host": "127.0.0.1", "port": 7420 },
  "publicUrl": "http://127.0.0.1:7420",
  "browser": { "binaryPath": "~/.cloakbrowser/chromium-<version>/chrome", "headless": true, "recycleAfterSessions": 20 },
  "sessions": { "max": 6, "minAvailableMemoryMb": 6144, "admissionWaitSeconds": 30, "defaultViewport": { "width": 1440, "height": 900 } },
  "run": { "timeoutSeconds": 120, "outputBytes": 32768, "takeoverWaitSeconds": 900 },
  "snapshot": { "maxChars": 24000, "textChars": 200 },
  "liveView": { "fps": 10, "quality": 70, "thumbnailWidth": 480, "thumbnailFps": 2 },
  "artifactsDir": "~/.local/share/cloak/artifacts"
}
```

Set `listen.host` to the host's Tailscale address to reach it from other machines, and `publicUrl`
to the address people open. Without `browser.binaryPath`, the CloakBrowser package downloads its
current binary, which needs a CloakBrowser license key (`CLOAKBROWSER_LICENSE_KEY`).

Run the daemon:

```bash
node packages/server/src/main.ts
```

The CLI reads the server address and token reference from `CLOAK_URL` and `CLOAK_TOKEN_REF`,
or from `~/.config/cloak/client.json`:

```json
{ "url": "http://127.0.0.1:7420", "tokenRef": "file:~/.config/cloak/client-token" }
```

`file:PATH` points at a file that contains only the token. Check the setup with `cloak doctor`.

## Use

```bash
id=$(cloak sessions create --json id | jq -r .id)
cloak run --session "$id" "await page.goto('https://example.com'); console.log(await snapshot(page))"
cloak run --session "$id" "await page.getByRef('e13').click(); console.log(await snapshot(page))"
cloak open "$id"
cloak sessions stop "$id"
cloak recordings get "$id"
```

`cloak guide` prints the agent guide. `cloak <command> --help` lists flags and examples.

## API

All routes need `Authorization: Bearer <token>`, or the web UI cookie set by `/login`.

| Method and path | What |
|---|---|
| `GET /api/health` | version, browser, memory and session counts |
| `POST /api/sessions` | create a session: `{ "viewport": { "width", "height" }, "record": true }` |
| `GET /api/sessions`, `GET /api/sessions/:id` | list or get sessions |
| `POST /api/sessions/:id/stop` | stop a session and finalise its recording |
| `DELETE /api/sessions/:id[?dryRun=1]` | delete a session and its artifacts |
| `POST /api/sessions/:id/runs` | `{ "code" }`, answered with NDJSON status lines and one result line |
| `GET /api/sessions/:id/live` | WebSocket: JPEG frames, session updates, take-over and input |
| `GET /api/recordings`, `GET /api/recordings/:id` | recording manifests |
| `GET /api/recordings/:id/files/:name` | video, trace or download (supports Range, `?download=1`) |

## License

MIT
