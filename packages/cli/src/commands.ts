import fs from "node:fs";
import {
  healthRecord,
  manifest,
  recordingList,
  runLine,
  sessionList,
  sessionRecord,
  type Manifest,
  type SessionRecord,
} from "@cloak/server/protocol";
import { z } from "zod";
import { boolFlag, stringFlag, type FlagSpec, type Parsed } from "./args.ts";
import { Client, readToken, resolve } from "./client.ts";
import { CliError, usage } from "./errors.ts";
import { guide } from "./guide.ts";
import { age, bytes, duration, json, project, table, writeErr, writeOut } from "./output.ts";

export type Command = {
  path: string[];
  args: string;
  summary: string;
  help: string;
  flags: FlagSpec[];
  jsonFields: string[];
  coreFields: string[];
  run: (parsed: Parsed) => Promise<number>;
};

const sessionFields = Object.keys(sessionRecord.shape);
const recordingFields = Object.keys(manifest.shape);

function one(parsed: Parsed, name: string): string {
  const [value, ...extra] = parsed.positionals;
  if (value === undefined) throw usage("missing_argument", `missing ${name}`);
  if (extra.length > 0) throw usage("unexpected_argument", `unexpected argument ${extra[0] ?? ""}`);
  return value;
}

function none(parsed: Parsed): void {
  if (parsed.positionals.length > 0) throw usage("unexpected_argument", `unexpected argument ${parsed.positionals[0] ?? ""}`);
}

function sessionId(value: string, source: string): string {
  if (!/^s_[a-z0-9]+$/.test(value)) throw usage("invalid_value", `${source} ${value} is not a session id (s_ followed by letters and digits)`);
  return value;
}

function limit(parsed: Parsed, fallback: number): number {
  const raw = stringFlag(parsed, "limit");
  if (raw === undefined) return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1) throw usage("invalid_value", `--limit ${raw} is not a positive integer`);
  return value;
}

function emitJson(parsed: Parsed, records: Record<string, unknown>[] | Record<string, unknown>, core: string[]): void {
  const fields = parsed.json.fields ?? core;
  json(Array.isArray(records) ? records.map((record) => project(record, fields)) : project(records, fields));
}

function describeSession(session: SessionRecord): string {
  const lines = [
    `${session.id} ${session.state}`,
    session.url === "" ? "about:blank" : session.url,
    `title: ${session.title}`,
    `viewport: ${session.viewport.width}x${session.viewport.height}`,
    `tabs: ${session.tabs}`,
    `recording: ${session.record ? "on" : "off"}`,
    `control: ${session.control === null ? "agent" : `human since ${session.control.since}`}`,
    `created: ${session.createdAt}`,
  ];
  if (session.stoppedAt !== null) lines.push(`stopped: ${session.stoppedAt}`);
  if (session.failure !== null) lines.push(`failure: ${session.failure}`);
  lines.push(`live: ${session.liveUrl}`);
  return lines.join("\n");
}

function viewportFlag(parsed: Parsed): { width: number; height: number } | undefined {
  const raw = stringFlag(parsed, "viewport");
  if (raw === undefined) return undefined;
  const match = /^(\d+)x(\d+)$/.exec(raw);
  const width = Number(match?.[1]);
  const height = Number(match?.[2]);
  if (match === null || width < 200 || width > 7680 || height < 200 || height > 4320) {
    throw usage("invalid_value", `--viewport ${raw} is not WxH between 200x200 and 7680x4320`);
  }
  return { width, height };
}

async function readCode(parsed: Parsed): Promise<string> {
  const file = stringFlag(parsed, "file");
  const sources = parsed.positionals.length + (file === undefined ? 0 : 1);
  if (sources === 0) throw usage("missing_argument", "missing code: pass CODE, --file PATH, or - for stdin");
  if (sources > 1) throw usage("too_many_sources", "pass code from one source: CODE, --file PATH, or -");
  const source = file ?? parsed.positionals[0] ?? "";
  if (source === "-" || file === "-") {
    if (process.stdin.isTTY) throw usage("missing_argument", "- reads code from stdin, but stdin is a terminal");
    const chunks: Buffer[] = [];
    for await (const chunk of process.stdin) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
    return Buffer.concat(chunks).toString("utf8");
  }
  if (file !== undefined) {
    if (!fs.existsSync(file)) throw usage("invalid_value", `--file ${file} does not exist`);
    return fs.readFileSync(file, "utf8");
  }
  return source;
}

function parseJsonLine(line: string): unknown {
  try {
    return JSON.parse(line);
  } catch {
    return undefined;
  }
}

const jsonFlagHelp = "--json [fields]   compact JSON, optionally only these comma-separated fields";

export const commands: Command[] = [
  {
    path: ["sessions", "create"],
    args: "[--viewport WxH] [--no-record]",
    summary: "create a browser session",
    help: `Creates an isolated browser context on cloakd and prints "created ID".
Takes about 1 s, or 2 to 4 s when the browser process has to start. When the
host is at its session cap or below its memory floor, cloakd queues the request
(30 s by default) and then refuses it with the reason.

Flags
  --viewport WxH    viewport size, default 1440x900 (from cloakd config)
  --no-record       skip video and trace recording
  ${jsonFlagHelp}

Examples
  cloak sessions create
  cloak sessions create --viewport 390x844 --no-record
  cloak sessions create --json id`,
    flags: [
      { name: "viewport", kind: "string", value: "WxH", summary: "viewport size" },
      { name: "no-record", kind: "bool", summary: "skip recording" },
    ],
    jsonFields: sessionFields,
    coreFields: ["id", "state", "viewport", "record", "liveUrl"],
    run: async (parsed) => {
      none(parsed);
      const viewport = viewportFlag(parsed);
      const client = new Client();
      const timer = setTimeout(() => writeErr("1s creating session (waits when the host is at capacity)"), 1000);
      const session = await client
        .json("POST", "/api/sessions", sessionRecord, { ...(viewport === undefined ? {} : { viewport }), record: !boolFlag(parsed, "no-record") })
        .finally(() => clearTimeout(timer));
      if (parsed.json.enabled) emitJson(parsed, session, ["id", "state", "viewport", "record", "liveUrl"]);
      else {
        writeOut(`created ${session.id}`);
        writeErr(`next: cloak run --session ${session.id} "await page.goto('https://example.com'); console.log(await snapshot(page))"`);
      }
      return 0;
    },
  },
  {
    path: ["sessions", "list"],
    args: "[--limit N]",
    summary: "list sessions, newest first",
    help: `Lists sessions known to cloakd since it started, newest first.

Flags
  --limit N         rows to print, default 20
  ${jsonFlagHelp}

Examples
  cloak sessions list
  cloak sessions list --json id,state,url`,
    flags: [{ name: "limit", kind: "string", value: "N", summary: "rows to print" }],
    jsonFields: sessionFields,
    coreFields: ["id", "state", "url", "title", "createdAt"],
    run: async (parsed) => {
      none(parsed);
      const max = limit(parsed, 20);
      const { sessions } = await new Client().json("GET", "/api/sessions", sessionList);
      const shown = sessions.slice(0, max);
      if (parsed.json.enabled) {
        emitJson(parsed, shown, ["id", "state", "url", "title", "createdAt"]);
        return 0;
      }
      if (sessions.length === 0) {
        writeOut("0 of 0 | no sessions; create one with cloak sessions create");
        return 0;
      }
      writeOut(table(["id", "state", "age", "url"], shown.map((session) => [session.id, session.state, age(session.createdAt), session.url])));
      writeOut(`${shown.length} of ${sessions.length}${sessions.length > shown.length ? " | --limit" : ""}`);
      return 0;
    },
  },
  {
    path: ["sessions", "get"],
    args: "ID",
    summary: "show one session",
    help: `Prints one session: id and state, URL, then labelled details and the live-view URL.

Flags
  ${jsonFlagHelp}

Examples
  cloak sessions get s_1a2b3c4d5e
  cloak sessions get s_1a2b3c4d5e --json state,url`,
    flags: [],
    jsonFields: sessionFields,
    coreFields: sessionFields,
    run: async (parsed) => {
      const id = sessionId(one(parsed, "session ID"), "session");
      const session = await new Client().json("GET", `/api/sessions/${id}`, sessionRecord);
      if (parsed.json.enabled) emitJson(parsed, session, sessionFields);
      else writeOut(describeSession(session));
      return 0;
    },
  },
  {
    path: ["sessions", "stop"],
    args: "ID",
    summary: "stop a session and save its recording",
    help: `Closes the session's browser context and finalises its video and trace.
Takes 1 to 3 s. Stopping a stopped session prints "unchanged" and exits 0.
The session can not be started again; its recording stays until deleted.

Examples
  cloak sessions stop s_1a2b3c4d5e`,
    flags: [],
    jsonFields: ["outcome", ...sessionFields],
    coreFields: ["outcome", "id", "state"],
    run: async (parsed) => {
      const id = sessionId(one(parsed, "session ID"), "session");
      const result = await new Client().json("POST", `/api/sessions/${id}/stop`, z.object({ outcome: z.enum(["stopped", "unchanged"]), session: sessionRecord }));
      if (parsed.json.enabled) emitJson(parsed, { outcome: result.outcome, ...result.session }, ["outcome", "id", "state"]);
      else {
        writeOut(result.outcome === "stopped" ? `stopped ${id}` : `unchanged ${id} is already ${result.session.state}`);
        if (result.session.record) writeErr(`next: cloak recordings get ${id}`);
      }
      return 0;
    },
  },
  {
    path: ["sessions", "delete"],
    args: "ID --yes",
    summary: "delete a session and its recording",
    help: `Stops the session if it is running, then permanently deletes its video, trace
and downloads. Refuses without --yes. --dry-run shows what would be deleted.

Flags
  --yes             confirm the deletion
  --dry-run         show what would be deleted, change nothing
  ${jsonFlagHelp}

Examples
  cloak sessions delete s_1a2b3c4d5e --dry-run
  cloak sessions delete s_1a2b3c4d5e --yes`,
    flags: [
      { name: "yes", kind: "bool", summary: "confirm" },
      { name: "dry-run", kind: "bool", summary: "preview" },
    ],
    jsonFields: ["outcome", "id", "bytes", "dir"],
    coreFields: ["outcome", "id", "bytes", "dir"],
    run: async (parsed) => {
      const id = sessionId(one(parsed, "session ID"), "session");
      const client = new Client();
      const result = z.object({ outcome: z.enum(["planned", "deleted"]), id: z.string(), bytes: z.number(), dir: z.string() });
      if (boolFlag(parsed, "dry-run") || !boolFlag(parsed, "yes")) {
        const preview = await client.json("DELETE", `/api/sessions/${id}?dryRun=1`, result.extend({ running: z.boolean() }));
        const what = `session ${id}${preview.running ? " (running)" : ""} and ${bytes(preview.bytes)} of artifacts in ${preview.dir}`;
        if (!boolFlag(parsed, "dry-run")) throw usage("confirmation_required", `delete needs --yes: it permanently removes ${what}`, { bytes: preview.bytes });
        if (parsed.json.enabled) emitJson(parsed, preview, ["outcome", "id", "bytes", "dir"]);
        else writeOut(`planned delete of ${what}`);
        return 0;
      }
      const deleted = await client.json("DELETE", `/api/sessions/${id}`, result);
      if (parsed.json.enabled) emitJson(parsed, deleted, ["outcome", "id", "bytes", "dir"]);
      else writeOut(`deleted ${id} and ${bytes(deleted.bytes)} of artifacts`);
      return 0;
    },
  },
  {
    path: ["run"],
    args: "[CODE | --file PATH | -] --session ID",
    summary: "run JavaScript against a session's page",
    help: `Runs JavaScript in the session's persistent scope and prints what it logs.
Globals: page, tabs, snapshot(page, opts), console. See cloak guide.
Usually under 5 s; cloakd stops waiting after 120 s. If a human holds control in
the web UI, the run waits for hand-back and says so on stderr.

Code comes from exactly one source: the CODE argument, --file PATH, or - (stdin).
Output goes to stdout, the error (if any) to stderr. Exit 1 when the code throws.

Flags
  --session ID      session to run in (default: CLOAK_SESSION)
  --file PATH       read code from a file
  --json            print {"ok","output","error","durationMs"} as one line

Environment
  CLOAK_SESSION     default session id

Examples
  cloak run --session s_1a2b3c4d5e "await page.goto('https://example.com'); console.log(await snapshot(page))"
  cloak run --session s_1a2b3c4d5e "await page.getByRef('e13').click(); console.log(await snapshot(page))"
  cloak run --session s_1a2b3c4d5e --file steps.js
  echo "console.log(page.url())" | cloak run --session s_1a2b3c4d5e -`,
    flags: [
      { name: "session", kind: "string", value: "ID", summary: "session id" },
      { name: "file", kind: "string", value: "PATH", summary: "code file" },
    ],
    jsonFields: ["ok", "output", "error", "durationMs"],
    coreFields: ["ok", "output", "error", "durationMs"],
    run: async (parsed) => {
      const flag = stringFlag(parsed, "session");
      const env = process.env.CLOAK_SESSION;
      if (flag === undefined && env === undefined) throw usage("missing_flag", "missing --session ID (or set CLOAK_SESSION)");
      const id = flag === undefined ? sessionId(env ?? "", "CLOAK_SESSION") : sessionId(flag, "--session");
      const code = await readCode(parsed);
      const response = await new Client().request("POST", `/api/sessions/${id}/runs`, { code });
      if (response.body === null) throw new CliError(1, "bad_response", "cloakd sent an empty run response");
      const decoder = new TextDecoder();
      let buffer = "";
      let result: Extract<z.infer<typeof runLine>, { type: "result" }> | undefined;
      const handle = (line: string) => {
        if (line.trim() === "") return;
        const parsedLine = runLine.safeParse(parseJsonLine(line));
        if (!parsedLine.success) throw new CliError(1, "bad_response", `cloakd sent an unexpected run line: ${line.slice(0, 200)}`);
        if (parsedLine.data.type === "status") writeErr(parsedLine.data.message);
        else result = parsedLine.data;
      };
      for await (const chunk of response.body) {
        buffer += decoder.decode(chunk, { stream: true });
        const lines = buffer.split("\n");
        buffer = lines.pop() ?? "";
        for (const line of lines) handle(line);
      }
      handle(buffer);
      if (result === undefined) throw new CliError(1, "unknown_outcome", `the run response ended without a result; check the session with cloak sessions get ${id}`);
      if (parsed.json.enabled) {
        if (!result.ok) {
          writeErr(JSON.stringify({ status: "error", reason: "run_failed", message: result.error, retryable: false, data: { output: result.output, durationMs: result.durationMs } }));
          return 1;
        }
        emitJson(parsed, result, ["ok", "output", "error", "durationMs"]);
        return 0;
      }
      if (result.output !== "") process.stdout.write(result.output);
      if (!result.ok) {
        writeErr(`error: ${result.error ?? "run failed"}`);
        return 1;
      }
      return 0;
    },
  },
  {
    path: ["recordings", "list"],
    args: "[--limit N]",
    summary: "list recordings, newest first",
    help: `Lists recorded sessions from cloakd's artifacts folder, newest first.
A recording keeps the session id. "live" duration means it is still recording.

Flags
  --limit N         rows to print, default 20
  ${jsonFlagHelp}

Examples
  cloak recordings list
  cloak recordings list --json sessionId,outcome,startedAt`,
    flags: [{ name: "limit", kind: "string", value: "N", summary: "rows to print" }],
    jsonFields: recordingFields,
    coreFields: ["sessionId", "outcome", "startedAt", "endedAt"],
    run: async (parsed) => {
      none(parsed);
      const max = limit(parsed, 20);
      const { recordings } = await new Client().json("GET", "/api/recordings", recordingList);
      const shown = recordings.slice(0, max);
      if (parsed.json.enabled) {
        emitJson(parsed, shown, ["sessionId", "outcome", "startedAt", "endedAt"]);
        return 0;
      }
      if (recordings.length === 0) {
        writeOut("0 of 0 | no recordings yet");
        return 0;
      }
      writeOut(table(["id", "outcome", "started", "duration"], shown.map((item) => [item.sessionId, item.outcome, item.startedAt, duration(item.startedAt, item.endedAt)])));
      writeOut(`${shown.length} of ${recordings.length}${recordings.length > shown.length ? " | --limit" : ""}`);
      return 0;
    },
  },
  {
    path: ["recordings", "get"],
    args: "ID",
    summary: "show one recording and its files",
    help: `Prints a recording's state, timing and visited URLs, then one line per file:
kind, size and URL. File URLs need the same token (or the web UI login).

Flags
  ${jsonFlagHelp}

Examples
  cloak recordings get s_1a2b3c4d5e`,
    flags: [],
    jsonFields: recordingFields,
    coreFields: recordingFields,
    run: async (parsed) => {
      const id = sessionId(one(parsed, "recording ID"), "recording");
      const client = new Client();
      const value: Manifest = await client.json("GET", `/api/recordings/${id}`, manifest);
      if (parsed.json.enabled) {
        emitJson(parsed, value, recordingFields);
        return 0;
      }
      const base = `${client.resolved.url}/api/recordings/${id}/files/`;
      const lines = [
        `${value.sessionId} ${value.outcome}`,
        `started: ${value.startedAt}`,
        `duration: ${duration(value.startedAt, value.endedAt)}`,
        `viewport: ${value.viewport.width}x${value.viewport.height}`,
        `browser: ${value.engine} ${value.browserVersion}`,
        `page: ${client.resolved.url}/#/recordings/${id}`,
        "",
        ...value.files.map((file) => `${file.kind}\t${bytes(file.bytes)}\t${base}${file.name.split("/").map(encodeURIComponent).join("/")}`),
        ...(value.files.length === 0 ? ["no files yet (the recording is written when the session stops)"] : []),
        "",
        ...value.urls.slice(0, 50).map((url) => `url\t${url}`),
        ...(value.urls.length > 50 ? [`…(+${value.urls.length - 50} urls, --json urls)`] : []),
      ];
      writeOut(lines.join("\n"));
      return 0;
    },
  },
  {
    path: ["open"],
    args: "ID",
    summary: "print the live-view URL of a session",
    help: `Prints the web UI URL where a human can watch the session, take over and hand back.
The URL needs the web UI login (a cloakd token).

Examples
  cloak open s_1a2b3c4d5e`,
    flags: [],
    jsonFields: ["liveUrl"],
    coreFields: ["liveUrl"],
    run: async (parsed) => {
      const id = sessionId(one(parsed, "session ID"), "session");
      const session = await new Client().json("GET", `/api/sessions/${id}`, sessionRecord);
      if (parsed.json.enabled) emitJson(parsed, session, ["liveUrl"]);
      else writeOut(session.liveUrl);
      return 0;
    },
  },
  {
    path: ["guide"],
    args: "",
    summary: "print the agent guide",
    help: "Prints the guide for agents: the run globals, snapshot rules and the workflow.",
    flags: [],
    jsonFields: [],
    coreFields: [],
    run: async (parsed) => {
      none(parsed);
      writeOut(guide);
      return 0;
    },
  },
  {
    path: ["doctor"],
    args: "",
    summary: "check config, token, server and browser",
    help: `Checks the client config, the token reference, cloakd reachability, token
acceptance, the browser and the memory floor. Never prompts. Exit 1 if a check fails.

Examples
  cloak doctor`,
    flags: [],
    jsonFields: ["checks"],
    coreFields: ["checks"],
    run: async (parsed) => {
      none(parsed);
      const checks: { name: string; ok: boolean; detail: string }[] = [];
      const check = (name: string, ok: boolean, detail: string) => checks.push({ name, ok, detail });
      const finish = () => {
        if (parsed.json.enabled) json({ checks });
        else writeOut(table(["check", "state", "detail"], checks.map((item) => [item.name, item.ok ? "ok" : "fail", item.detail])));
        return checks.every((item) => item.ok) ? 0 : 1;
      };
      let resolved;
      try {
        resolved = resolve();
        check("config", true, `url from ${resolved.urlSource}, token from ${resolved.tokenSource}`);
      } catch (error) {
        if (!(error instanceof CliError)) throw error;
        check("config", false, error.message);
        return finish();
      }
      try {
        readToken(resolved.tokenRef);
        check("token", true, `${resolved.tokenRef} readable`);
      } catch (error) {
        if (!(error instanceof CliError)) throw error;
        check("token", false, error.message);
        return finish();
      }
      try {
        const health = await new Client().json("GET", "/api/health", healthRecord);
        check("server", true, `cloakd ${health.version} at ${resolved.url}`);
        check("auth", true, `accepted as ${health.client}`);
        check("browser", true, health.browser.running ? `${health.browser.version ?? ""} running, ${health.browser.sessionsServed} of ${health.browser.recycleAfter} sessions before recycle` : "not started; launches with the first session");
        check("memory", health.memory.availableMb >= health.memory.floorMb, `${health.memory.availableMb} MB available, floor ${health.memory.floorMb} MB`);
        check("sessions", health.sessions.running < health.sessions.max, `${health.sessions.running} of ${health.sessions.max} running`);
      } catch (error) {
        if (!(error instanceof CliError)) throw error;
        check(error.reason === "unauthorized" ? "auth" : "server", false, error.message);
      }
      return finish();
    },
  },
];
