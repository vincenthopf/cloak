import fs from "node:fs";

export function availableMemoryMb(): number {
  const meminfo = fs.readFileSync("/proc/meminfo", "utf8");
  const match = /^MemAvailable:\s+(\d+) kB$/m.exec(meminfo);
  if (match?.[1] === undefined) throw new Error("MemAvailable missing from /proc/meminfo");
  return Math.floor(Number(match[1]) / 1024);
}
