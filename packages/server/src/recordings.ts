import fs from "node:fs";
import path from "node:path";
import { manifest, type Manifest } from "./protocol.ts";

export class Recordings {
  private readonly root: string;

  constructor(root: string) {
    this.root = root;
    fs.mkdirSync(root, { recursive: true });
  }

  dir(sessionId: string): string {
    return path.join(this.root, sessionId);
  }

  write(value: Manifest): void {
    const dir = this.dir(value.sessionId);
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, "manifest.json");
    fs.writeFileSync(`${file}.tmp`, `${JSON.stringify(value, null, 2)}\n`);
    fs.renameSync(`${file}.tmp`, file);
  }

  read(sessionId: string): Manifest | undefined {
    if (!/^s_[a-z0-9]+$/.test(sessionId)) return undefined;
    const file = path.join(this.dir(sessionId), "manifest.json");
    if (!fs.existsSync(file)) return undefined;
    const parsed = manifest.safeParse(JSON.parse(fs.readFileSync(file, "utf8")));
    if (!parsed.success) throw new Error(`manifest ${file} is invalid: ${parsed.error.message}`);
    return parsed.data;
  }

  list(): Manifest[] {
    return fs
      .readdirSync(this.root)
      .map((name) => this.read(name))
      .filter((value): value is Manifest => value !== undefined && value.record)
      .sort((a, b) => b.startedAt.localeCompare(a.startedAt));
  }

  file(sessionId: string, name: string): string | undefined {
    const value = this.read(sessionId);
    if (value?.files.some((file) => file.name === name) !== true) return undefined;
    return path.join(this.dir(sessionId), name);
  }

  size(sessionId: string): number {
    const walk = (dir: string): number =>
      fs.readdirSync(dir, { withFileTypes: true }).reduce((total, entry) => {
        const full = path.join(dir, entry.name);
        return total + (entry.isDirectory() ? walk(full) : fs.statSync(full).size);
      }, 0);
    const dir = this.dir(sessionId);
    return fs.existsSync(dir) ? walk(dir) : 0;
  }

  remove(sessionId: string): void {
    fs.rmSync(this.dir(sessionId), { recursive: true, force: true });
  }
}
