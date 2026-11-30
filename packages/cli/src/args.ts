import { usage } from "./errors.ts";

export type FlagKind = "bool" | "string";
export type FlagSpec = { name: string; kind: FlagKind; value?: string; summary: string };

export type Parsed = {
  flags: Map<string, string | true>;
  positionals: string[];
  json: { enabled: boolean; fields: string[] | undefined };
};

export function distance(a: string, b: string): number {
  const row = Array.from({ length: b.length + 1 }, (_, index) => index);
  for (let i = 1; i <= a.length; i += 1) {
    let diagonal = row[0] ?? 0;
    row[0] = i;
    for (let j = 1; j <= b.length; j += 1) {
      const above = row[j] ?? 0;
      row[j] = Math.min(above + 1, (row[j - 1] ?? 0) + 1, diagonal + (a[i - 1] === b[j - 1] ? 0 : 1));
      diagonal = above;
    }
  }
  return row[b.length] ?? 0;
}

export function closest(input: string, options: string[]): string | undefined {
  let best: { option: string; score: number } | undefined;
  for (const option of options) {
    const score = distance(input, option);
    if (best === undefined || score < best.score) best = { option, score };
  }
  if (best === undefined) return undefined;
  return best.score <= Math.max(2, Math.floor(best.option.length / 2)) ? best.option : undefined;
}

export function parse(tokens: string[], specs: FlagSpec[], jsonFields: string[]): Parsed {
  const flags = new Map<string, string | true>();
  const positionals: string[] = [];
  const json: Parsed["json"] = { enabled: false, fields: undefined };
  const known = [...specs.map((spec) => `--${spec.name}`), "--json", "--help"];
  let index = 0;
  let rest = false;
  while (index < tokens.length) {
    const token = tokens[index] ?? "";
    index += 1;
    if (rest || token === "-" || !token.startsWith("-")) {
      positionals.push(token);
      continue;
    }
    if (token === "--") {
      rest = true;
      continue;
    }
    const [name, inline] = token.startsWith("--") ? splitInline(token) : [token, undefined];
    if (name === "--json") {
      const next = inline ?? tokens[index];
      const fields = next?.split(",");
      if (fields !== undefined && next !== undefined && !next.startsWith("-") && fields.every((field) => jsonFields.includes(field))) {
        json.fields = fields;
        if (inline === undefined) index += 1;
      } else if (inline !== undefined) {
        const unknown = fields?.find((field) => !jsonFields.includes(field)) ?? inline;
        const match = closest(unknown, jsonFields);
        throw usage("unknown_field", `unknown --json field ${unknown}${match === undefined ? "" : ` | closest: ${match}`} | fields: ${jsonFields.join(",")}`, match === undefined ? {} : { closest: match });
      }
      json.enabled = true;
      continue;
    }
    if (name === "--help" || name === "-h") {
      flags.set("help", true);
      continue;
    }
    const spec = specs.find((candidate) => `--${candidate.name}` === name);
    if (spec === undefined) {
      const match = closest(name, known);
      throw usage("unknown_flag", `unknown flag ${name}${match === undefined ? "" : ` | closest: ${match}`}`, match === undefined ? {} : { closest: match });
    }
    if (spec.kind === "bool") {
      if (inline !== undefined) throw usage("invalid_value", `--${spec.name} takes no value`);
      flags.set(spec.name, true);
      continue;
    }
    const value = inline ?? tokens[index];
    if (value === undefined || (inline === undefined && value.startsWith("--"))) {
      throw usage("missing_value", `--${spec.name} needs a value${spec.value === undefined ? "" : ` (${spec.value})`}`);
    }
    if (inline === undefined) index += 1;
    flags.set(spec.name, value);
  }
  return { flags, positionals, json };
}

function splitInline(token: string): [string, string | undefined] {
  const at = token.indexOf("=");
  return at === -1 ? [token, undefined] : [token.slice(0, at), token.slice(at + 1)];
}

export function stringFlag(parsed: Parsed, name: string): string | undefined {
  const value = parsed.flags.get(name);
  return typeof value === "string" ? value : undefined;
}

export function boolFlag(parsed: Parsed, name: string): boolean {
  return parsed.flags.get(name) === true;
}
