import path from "node:path";
import { Auth } from "./auth.ts";
import { loadConfig, publicUrl } from "./config.ts";
import { LiveView } from "./live-view.ts";
import { Recordings } from "./recordings.ts";
import { Sessions } from "./sessions.ts";
import { createServer } from "./http.ts";
import { VaultService } from "./vault.ts";

const version = "2.0.0-dev";

const { config, source } = loadConfig();
const auth = new Auth(config.tokensFile);
const recordings = new Recordings(config.artifactsDir);
const vault = new VaultService(config.vault.socketPath, config.vault.requestTimeoutSeconds * 1000);
const sessions = new Sessions(config, recordings, vault);
const viewport = config.sessions.defaultViewport;
const liveView = new LiveView({
  full: { maxWidth: 1920, maxHeight: 1200, quality: config.liveView.quality, intervalMs: 1000 / config.liveView.fps },
  thumb: {
    maxWidth: config.liveView.thumbnailWidth,
    maxHeight: Math.round((config.liveView.thumbnailWidth * viewport.height) / viewport.width),
    quality: 50,
    intervalMs: 1000 / config.liveView.thumbnailFps,
  },
});
const webDir = path.resolve(import.meta.dirname, "../../web/dist");

const server = createServer({ config, auth, sessions, recordings, liveView, vault, webDir, version });

server.listen(config.listen.port, config.listen.host, () => {
  console.error(`cloakd ${version} listening on ${config.listen.host}:${config.listen.port}`);
  console.error(`config: ${source}`);
  console.error(`tokens: ${config.tokensFile} (${auth.count} clients)`);
  console.error(`artifacts: ${config.artifactsDir}`);
  console.error(`vault broker: ${vault.broker.socketPath}`);
  console.error(`web ui: ${publicUrl(config)}/`);
});

let closing = false;
const shutdown = (signal: string) => {
  if (closing) return;
  closing = true;
  console.error(`${signal}: stopping sessions and the browser`);
  server.close();
  sessions.shutdown().then(
    () => process.exit(0),
    (error: unknown) => {
      console.error(`shutdown failed: ${error instanceof Error ? error.message : String(error)}`);
      process.exit(1);
    },
  );
};
process.on("SIGINT", () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGHUP", () => shutdown("SIGHUP"));
