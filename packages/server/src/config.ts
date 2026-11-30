import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { configDir, defaultArtifactsDir, expandHome } from "./paths.ts";

const viewportSchema = z.object({
  width: z.number().int().min(200).max(7680),
  height: z.number().int().min(200).max(4320),
});

const configSchema = z
  .object({
    listen: z
      .object({
        host: z.string().default("127.0.0.1"),
        port: z.number().int().min(1).max(65535).default(7420),
      })
      .prefault({}),
    publicUrl: z.url().optional(),
    tokensFile: z.string().default(path.join(configDir, "tokens")),
    artifactsDir: z.string().default(defaultArtifactsDir),
    browser: z
      .object({
        binaryPath: z.string().optional(),
        headless: z.boolean().default(true),
        recycleAfterSessions: z.number().int().min(1).default(20),
      })
      .prefault({}),
    sessions: z
      .object({
        max: z.number().int().min(1).default(6),
        minAvailableMemoryMb: z.number().int().min(0).default(6144),
        admissionWaitSeconds: z.number().min(0).default(30),
        defaultViewport: viewportSchema.default({ width: 1440, height: 900 }),
      })
      .prefault({}),
    run: z
      .object({
        timeoutSeconds: z.number().min(1).default(120),
        outputBytes: z.number().int().min(1024).default(32768),
        takeoverWaitSeconds: z.number().min(1).default(900),
      })
      .prefault({}),
    snapshot: z
      .object({
        maxChars: z.number().int().min(1000).default(24000),
        textChars: z.number().int().min(20).default(200),
      })
      .prefault({}),
    liveView: z
      .object({
        fps: z.number().min(1).max(30).default(10),
        quality: z.number().int().min(10).max(100).default(70),
        thumbnailWidth: z.number().int().min(100).default(480),
        thumbnailFps: z.number().min(0.2).max(10).default(2),
      })
      .prefault({}),
    vault: z
      .object({
        socketPath: z.string().optional(),
        requestTimeoutSeconds: z.number().min(1).max(120).default(20),
      })
      .prefault({}),
  })
  .strict();

export type Config = z.infer<typeof configSchema>;
export type Viewport = z.infer<typeof viewportSchema>;

export function loadConfig(): { config: Config; source: string } {
  const file = process.env.CLOAKD_CONFIG ?? path.join(configDir, "cloakd.json");
  const raw: unknown = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : {};
  const parsed = configSchema.safeParse(raw);
  if (!parsed.success) {
    throw new Error(`invalid config ${file}: ${z.prettifyError(parsed.error)}`);
  }
  const config = parsed.data;
  config.tokensFile = expandHome(config.tokensFile);
  config.artifactsDir = expandHome(config.artifactsDir);
  if (config.browser.binaryPath !== undefined) config.browser.binaryPath = expandHome(config.browser.binaryPath);
  if (config.vault.socketPath !== undefined) config.vault.socketPath = expandHome(config.vault.socketPath);
  return { config, source: fs.existsSync(file) ? file : `${file} (missing, using defaults)` };
}

export function publicUrl(config: Config): string {
  if (config.publicUrl !== undefined) return config.publicUrl.replace(/\/$/, "");
  const host = config.listen.host === "0.0.0.0" ? "127.0.0.1" : config.listen.host;
  return `http://${host}:${config.listen.port}`;
}
