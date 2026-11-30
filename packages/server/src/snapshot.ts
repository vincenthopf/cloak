import { structuredPatch } from "diff";
import type { Page } from "playwright-core";
import { z } from "zod";

export const snapshotOptionsSchema = z
  .object({
    interactive: z.boolean().optional(),
    ref: z
      .string()
      .regex(/^(f\d+)?e\d+$/, "ref looks like e12 or f1e3")
      .optional(),
    selector: z.string().min(1).optional(),
    maxDepth: z.number().int().min(1).optional(),
  })
  .strict()
  .refine((value) => value.ref === undefined || value.selector === undefined, "pass ref or selector, not both");

export type SnapshotOptions = z.infer<typeof snapshotOptionsSchema>;

export class SnapshotTooLargeError extends Error {
  override name = "SnapshotTooLargeError";
}

export class Snapshot {
  readonly tree: string;
  readonly diff: string;
  readonly first: boolean;

  constructor(tree: string, diff: string, first: boolean) {
    this.tree = tree;
    this.diff = diff;
    this.first = first;
  }

  toString(): string {
    if (this.first) return this.tree;
    return this.diff === "" ? "(snapshot unchanged)" : this.diff;
  }
}

const interactiveRoles = new Set([
  "button",
  "checkbox",
  "combobox",
  "link",
  "listbox",
  "menuitem",
  "menuitemcheckbox",
  "menuitemradio",
  "option",
  "radio",
  "searchbox",
  "slider",
  "spinbutton",
  "switch",
  "tab",
  "textbox",
  "treeitem",
]);

type Line = { indent: string; role: string; name: string | undefined; attrs: string; rest: string | undefined };

function parseLine(line: string): Line | undefined {
  const head = /^(\s*)- ([\w/-]+)/.exec(line);
  if (head?.[1] === undefined || head[2] === undefined) return undefined;
  let cursor = head[0].length;
  let name: string | undefined;
  if (line[cursor] === " " && line[cursor + 1] === '"') {
    let end = cursor + 2;
    while (end < line.length && line[end] !== '"') end += line[end] === "\\" ? 2 : 1;
    name = line.slice(cursor + 2, end);
    cursor = end + 1;
  }
  const attrsMatch = /^((?: \[[^\]]*\]| \([^)]*\))*)/.exec(line.slice(cursor));
  const attrs = attrsMatch?.[1] ?? "";
  cursor += attrs.length;
  const tail = line.slice(cursor);
  const rest = tail.startsWith(": ") ? tail.slice(2) : tail === ":" ? "" : undefined;
  if (rest === undefined && tail !== "") return undefined;
  return { indent: head[1], role: head[2], name, attrs, rest };
}

function clip(text: string, limit: number): string {
  return text.length > limit ? `${text.slice(0, limit)}…(+${text.length - limit} chars)` : text;
}

function clipLine(line: string, limit: number): string {
  const parsed = parseLine(line);
  if (parsed === undefined) return line.length > limit * 2 ? clip(line, limit) : line;
  const name = parsed.name === undefined ? "" : ` "${clip(parsed.name, limit)}"`;
  const rest = parsed.rest === undefined ? "" : parsed.rest === "" ? ":" : `: ${clip(parsed.rest, limit)}`;
  return `${parsed.indent}- ${parsed.role}${name}${parsed.attrs}${rest}`;
}

function interactiveOnly(lines: string[]): string[] {
  const kept: string[] = [];
  for (const line of lines) {
    const parsed = parseLine(line);
    if (parsed === undefined || !interactiveRoles.has(parsed.role)) continue;
    const name = parsed.name === undefined ? "" : ` "${parsed.name}"`;
    const value = parsed.rest === undefined || parsed.rest === "" ? "" : `: ${parsed.rest}`;
    kept.push(`- ${parsed.role}${name}${parsed.attrs}${value}`);
  }
  return kept;
}

function unifiedDiff(previous: string, current: string): string {
  const patch = structuredPatch("previous", "current", `${previous}\n`, `${current}\n`, undefined, undefined, { context: 2 });
  return patch.hunks
    .map((hunk) => [`@@ -${hunk.oldStart},${hunk.oldLines} +${hunk.newStart},${hunk.newLines} @@`, ...hunk.lines].join("\n"))
    .join("\n");
}

export type SnapshotLimits = { maxChars: number; textChars: number };

export type SnapshotPrivacy = {
  secretRefs(page: Page, refs: string[]): Promise<Set<string>>;
  redact(text: string): string;
  mark: string;
};

const fieldRoles = new Set(["textbox", "searchbox", "combobox", "spinbutton"]);

async function maskFields(page: Page, lines: string[], privacy: SnapshotPrivacy): Promise<string[]> {
  const candidates = new Map<number, { line: Line; ref: string }>();
  lines.forEach((text, index) => {
    const line = parseLine(text);
    const ref = line === undefined ? undefined : /\[ref=((?:f\d+)?e\d+)\]/.exec(line.attrs)?.[1];
    if (line !== undefined && ref !== undefined && fieldRoles.has(line.role)) candidates.set(index, { line, ref });
  });
  if (candidates.size === 0) return lines;
  const secret = await privacy.secretRefs(page, [...candidates.values()].map((candidate) => candidate.ref));
  if (secret.size === 0) return lines;
  return lines.map((text, index) => {
    const candidate = candidates.get(index);
    if (candidate === undefined || !secret.has(candidate.ref)) return text;
    const { indent, role, name, attrs } = candidate.line;
    return `${indent}- ${role}${name === undefined ? "" : ` "${name}"`}${attrs}: ${privacy.mark}`;
  });
}

export class Snapshotter {
  private readonly previous = new WeakMap<Page, Map<string, string>>();

  private readonly limits: SnapshotLimits;
  private readonly privacy: SnapshotPrivacy;

  constructor(limits: SnapshotLimits, privacy: SnapshotPrivacy) {
    this.limits = limits;
    this.privacy = privacy;
  }

  async take(page: Page, options: SnapshotOptions): Promise<Snapshot> {
    const depth = options.maxDepth === undefined ? {} : { depth: options.maxDepth };
    const target =
      options.ref !== undefined
        ? page.getByRef(options.ref)
        : options.selector !== undefined
          ? page.locator(options.selector)
          : undefined;
    const raw = target === undefined ? await page.ariaSnapshot({ mode: "ai", ...depth }) : await target.ariaSnapshot({ mode: "ai", ...depth });
    let lines = await maskFields(page, raw.split("\n"), this.privacy);
    lines = lines.map((line) => clipLine(this.privacy.redact(line), this.limits.textChars));
    if (options.interactive === true) lines = interactiveOnly(lines);
    const header = target === undefined ? [`url: ${page.url()}`, `title: ${await page.title()}`] : [];
    const tree = this.privacy.redact([...header, ...lines].join("\n"));
    const scope = `${options.ref ?? ""}|${options.selector ?? ""}|${options.interactive === true}|${options.maxDepth ?? ""}`;
    let scopes = this.previous.get(page);
    if (scopes === undefined) {
      scopes = new Map();
      this.previous.set(page, scopes);
    }
    const before = scopes.get(scope);
    const diff = before === undefined ? "" : unifiedDiff(before, tree);
    const first = before === undefined || diff.length > tree.length;
    const printed = first ? tree : diff;
    if (printed.length > this.limits.maxChars) {
      throw new SnapshotTooLargeError(
        `snapshot is ${printed.length} chars, over the ${this.limits.maxChars} limit. Narrow it with { interactive: true }, { ref }, { selector } or { maxDepth }`,
      );
    }
    scopes.set(scope, tree);
    return new Snapshot(tree, diff, first);
  }
}
