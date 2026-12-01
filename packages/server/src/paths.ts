import os from "node:os";
import path from "node:path";

export function expandHome(input: string): string {
  if (input === "~") return os.homedir();
  if (input.startsWith("~/")) return path.join(os.homedir(), input.slice(2));
  return input;
}

export const configDir = path.join(os.homedir(), ".config", "cloak");
export const defaultArtifactsDir = path.join(os.homedir(), ".local", "share", "cloak", "artifacts");
export const defaultProfilesDir = path.join(os.homedir(), ".local", "share", "cloak", "profiles");
