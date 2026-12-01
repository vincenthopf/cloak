import fs from "node:fs";
import { launch } from "cloakbrowser";
import { firefox, type Browser } from "playwright-core";
import type { EngineKind } from "./protocol.ts";

export type EngineSpec =
  | {
      kind: "cloakbrowser";
      binaryPath: string | undefined;
      headless: boolean;
      timezone: string;
      locale: string;
      tag: string;
    }
  | {
      kind: "camoufox";
      binaryPath: string | undefined;
      headless: boolean;
      timezone: string;
      locale: string;
      tag: string;
    };

export type LaunchedEngine = {
  kind: EngineKind;
  browser: Browser;
  pid: number | null;
  screencast: "cdp" | "screenshot";
  supportsMobile: boolean;
};

function findTaggedBrowserPid(tag: string): number | null {
  const marker = `--cloakd-tag=${tag}`;
  let entries: string[];
  try {
    entries = fs.readdirSync("/proc");
  } catch (error) {
    console.error(`pid lookup skipped: ${error instanceof Error ? error.message : String(error)}`);
    return null;
  }
  for (const entry of entries) {
    if (!/^\d+$/.test(entry)) continue;
    const pid = Number(entry);
    if (pid === process.pid) continue;
    let cmdline: string;
    try {
      cmdline = fs.readFileSync(`/proc/${entry}/cmdline`, "utf8");
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "ENOENT" && code !== "EACCES" && code !== "ESRCH") {
        console.error(`pid lookup read failed on ${pid}: ${code ?? String(error)}`);
      }
      continue;
    }
    if (cmdline.includes(marker) && !cmdline.includes("--type=")) return pid;
  }
  return null;
}

function readBrowserPid(browser: Browser, tag: string): number | null {
  const processFn = Reflect.get(browser, "process");
  if (typeof processFn === "function") {
    const child: unknown = Reflect.apply(processFn, browser, []);
    if (typeof child === "object" && child !== null) {
      const pid: unknown = Reflect.get(child, "pid");
      if (typeof pid === "number" && pid > 0) return pid;
    }
  }
  return findTaggedBrowserPid(tag);
}

export async function launchEngine(spec: EngineSpec): Promise<LaunchedEngine> {
  switch (spec.kind) {
    case "cloakbrowser": {
      if (spec.binaryPath !== undefined) process.env.CLOAKBROWSER_BINARY_PATH = spec.binaryPath;
      const browser = await launch({
        headless: spec.headless,
        timezone: spec.timezone,
        locale: spec.locale,
        args: [`--cloakd-tag=${spec.tag}`],
        launchOptions: { handleSIGINT: false, handleSIGTERM: false, handleSIGHUP: false },
      });
      return {
        kind: "cloakbrowser",
        browser,
        pid: readBrowserPid(browser, spec.tag),
        screencast: "cdp",
        supportsMobile: true,
      };
    }
    case "camoufox": {
      if (spec.binaryPath === undefined || !fs.existsSync(spec.binaryPath)) {
        throw new Error(
          `camoufox engine requires browser.binaryPath pointing to an installed camoufox binary (got ${spec.binaryPath ?? "none"})`,
        );
      }
      const browser = await firefox.launch({
        executablePath: spec.binaryPath,
        headless: spec.headless,
        handleSIGINT: false,
        handleSIGTERM: false,
        handleSIGHUP: false,
      });
      return {
        kind: "camoufox",
        browser,
        pid: readBrowserPid(browser, spec.tag),
        screencast: "screenshot",
        supportsMobile: false,
      };
    }
    default: {
      const unreachable: never = spec;
      throw new Error(`unsupported browser engine: ${String(unreachable)}`);
    }
  }
}

export function reapOrphanBrowsers(tag: string, excludePid?: number | null): number {
  const marker = `--cloakd-tag=${tag}`;
  let reaped = 0;
  let entries: string[];
  try {
    entries = fs.readdirSync("/proc");
  } catch (error) {
    console.error(`orphan reaper skipped: ${error instanceof Error ? error.message : String(error)}`);
    return 0;
  }
  for (const entry of entries) {
    if (!/^\d+$/.test(entry)) continue;
    const pid = Number(entry);
    if (pid === process.pid || pid === excludePid) continue;
    let cmdline: string;
    try {
      cmdline = fs.readFileSync(`/proc/${entry}/cmdline`, "utf8");
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "ENOENT" && code !== "EACCES" && code !== "ESRCH") {
        console.error(`orphan reaper read failed on pid ${pid}: ${code ?? String(error)}`);
      }
      continue;
    }
    if (!cmdline.includes(marker)) continue;
    try {
      process.kill(pid, "SIGTERM");
      reaped += 1;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "ESRCH") console.error(`orphan reaper failed on pid ${pid}: ${code ?? String(error)}`);
    }
  }
  return reaped;
}
