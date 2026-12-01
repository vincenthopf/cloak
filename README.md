# cloak

Self-hosted browser sessions for AI agents. One daemon per host (`cloakd`) runs a managed
[CloakBrowser](https://github.com/CloakHQ/CloakBrowser) Chromium process (or an optional local
Camoufox Firefox binary) and gives each session its own isolated browser context. Agents drive
sessions with Playwright-shaped JavaScript through the `cloak` CLI. People watch, take over
(desktop and mobile) and replay sessions in the web UI.

## What it does

- Sessions: isolated browser contexts with selectable device identities (`macos-chrome`,
  `iphone-safari`, `linux-desktop`), `Australia/Sydney` / `en-AU` defaults, optional persistent
  storage profiles (`--profile NAME`), caps on concurrent sessions and open pages (3 by default),
  memory floor enforcement (6 GB default), idle reaping, and orphan Chromium reaping.
- Stealth & pacing: optional per-session human-like pointer/typing behavior (`--human default|careful`
  via `cloakbrowser/human`) and per-domain navigation rate limiting (`--pace-ms MS`).
- `cloak run`: JavaScript with top-level await against `page`, in a per-session `node:vm` context
  whose variables persist between runs. 120 s and 32 KiB of output per run.
- Snapshots: `snapshot(page, opts)` prints Playwright's AI aria tree with `[ref=eN]` markers the first
  time, then a unified diff per scope. Refs work with `page.getByRef('e12')`.
- Events: popups, new tabs, downloads, dialogs and closed tabs appear as `[event]` lines in the next run.
- Recording: video (Playwright `recordVideo`) and a Playwright trace per session, with a JSON manifest.
- Web UI: live thumbnails, full live view with desktop + mobile keyboard relay take-over and hand-back,
  and recordings with video playback and trace download.

## Layout

| Path | What |
|---|---|
| `packages/server` | `cloakd`: HTTP/WS API, engine host, identities, pacing, sessions, snapshots, recording, live view |
| `packages/cli` | `cloak`: the agent CLI, compiled to one binary with bun |
| `packages/web` | the web UI (Vite, plain TypeScript), served by `cloakd` |
| `deploy` | `cloakd.service` systemd user unit and `install-service.sh` |

## Setup

Needs Node 22.18+, pnpm and bun.

```bash
pnpm install
pnpm build          # builds the web UI and writes the CLI binary to packages/cli/dist/cloak
```

Configuration lives outside the repo in `~/.config/cloak/`:

```bash
mkdir -p ~/.config/cloak && chmod 700 ~/.config/cloak
umask 077
printf 'my-laptop %s\n' "$(openssl rand -hex 32)" > ~/.config/cloak/tokens
```

`~/.config/cloak/cloakd.json` is optional. Every key has a default:

```json
{
  "listen": { "host": "127.0.0.1", "port": 7420 },
  "publicUrl": "https://dbox01.nutria-koi.ts.net:7421",
  "browser": { "engine": "cloakbrowser", "binaryPath": "~/.cloakbrowser/chromium-<version>/chrome", "headless": true, "recycleAfterSessions": 20 },
  "sessions": { "max": 3, "maxPages": 3, "minAvailableMemoryMb": 6144, "idleTimeoutSeconds": 1800, "defaultIdentity": "macos-chrome", "defaultTimezone": "Australia/Sydney", "defaultLocale": "en-AU" },
  "artifactsDir": "~/.local/share/cloak/artifacts",
  "profilesDir": "~/.local/share/cloak/profiles"
}
```

Install and start as a systemd user service (with memory caps and OOM protection):

```bash
./deploy/install-service.sh
tailscale serve --bg --https=7421 http://127.0.0.1:7420
```

The CLI reads the server address and token reference from `CLOAK_URL` and `CLOAK_TOKEN_REF`,
or from `~/.config/cloak/client.json`:

```json
{ "url": "http://127.0.0.1:7420", "tokenRef": "file:~/.config/cloak/client-token" }
```

Check the setup with `cloak doctor`.

## Use

```bash
id=$(cloak sessions create --identity macos-chrome --json id | jq -r .id)
cloak run --session "$id" "await page.goto('https://example.com'); console.log(await snapshot(page))"
cloak run --session "$id" "await page.getByRef('e13').click(); console.log(await snapshot(page))"
cloak open "$id"
cloak sessions stop "$id"
cloak recordings get "$id"
```

## API

All routes need `Authorization: Bearer <token>`, or the web UI cookie set by `/login`.

| Method and path | What |
|---|---|
| `GET /api/health` | version, engine, browser PID, memory, session and open page counts |
| `GET /api/profiles` | list saved persistent profiles |
| `POST /api/sessions` | create a session (`identity`, `profile`, `viewport`, `timezone`, `locale`, `human`, `paceMs`, `record`) |
| `GET /api/sessions`, `GET /api/sessions/:id` | list or get sessions |
| `POST /api/sessions/:id/stop` | stop a session, save its profile and finalise its recording |
| `DELETE /api/sessions/:id[?dryRun=1]` | delete a session and its artifacts |
| `POST /api/sessions/:id/runs` | `{ "code" }`, answered with NDJSON status lines and one result line |
| `GET /api/sessions/:id/live` | WebSocket: JPEG frames, session updates, take-over, mouse/wheel/key/text input |
| `GET /api/recordings`, `GET /api/recordings/:id` | recording manifests |
| `GET /api/recordings/:id/files/:name` | video, trace or download (supports Range, `?download=1`) |

## License

MIT
