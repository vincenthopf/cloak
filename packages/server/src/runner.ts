import util from "node:util";
import vm from "node:vm";
import { parse, type Node, type Pattern, type Statement, type ModuleDeclaration } from "acorn";
import { Snapshot } from "./snapshot.ts";

class CodeError extends Error {
  override name = "CodeError";
}

function source(code: string, node: Node): string {
  return code.slice(node.start, node.end);
}

function patternNames(pattern: Pattern, names: string[]): void {
  if (pattern.type === "Identifier") names.push(pattern.name);
  else if (pattern.type === "ObjectPattern") {
    for (const property of pattern.properties) {
      if (property.type === "RestElement") patternNames(property.argument, names);
      else patternNames(property.value, names);
    }
  } else if (pattern.type === "ArrayPattern") {
    for (const element of pattern.elements) if (element !== null) patternNames(element, names);
  } else if (pattern.type === "RestElement") patternNames(pattern.argument, names);
  else if (pattern.type === "AssignmentPattern") patternNames(pattern.left, names);
}

function rewriteStatement(code: string, statement: Statement | ModuleDeclaration, hoisted: string[]): string | undefined {
  if (statement.type === "VariableDeclaration" && (statement.kind === "var" || statement.kind === "let" || statement.kind === "const")) {
    return statement.declarations
      .map((declarator) => {
        if (declarator.init !== null && declarator.init !== undefined) {
          return `;(${source(code, declarator.id)} = ${source(code, declarator.init)});`;
        }
        const names: string[] = [];
        patternNames(declarator.id, names);
        return names.map((name) => `;(${name} = undefined);`).join("");
      })
      .join("");
  }
  if (statement.type === "FunctionDeclaration" && statement.id !== null) {
    hoisted.push(`globalThis[${JSON.stringify(statement.id.name)}] = ${statement.id.name};`);
    return undefined;
  }
  if (statement.type === "ClassDeclaration" && statement.id !== null) {
    return `;(${statement.id.name} = ${source(code, statement)});`;
  }
  return undefined;
}

export function prepare(code: string): string {
  let program;
  try {
    program = parse(code, { ecmaVersion: "latest", sourceType: "script", allowAwaitOutsideFunction: true, allowReturnOutsideFunction: true });
  } catch (error) {
    if (error instanceof SyntaxError && error.message.includes("'import' and 'export'")) {
      throw new CodeError("import and export are not available in run; page, tabs, snapshot and console are globals");
    }
    throw error;
  }
  const hoisted: string[] = [];
  let output = "";
  let cursor = 0;
  for (const statement of program.body) {
    const replacement = rewriteStatement(code, statement, hoisted);
    if (replacement === undefined) continue;
    output += code.slice(cursor, statement.start) + replacement;
    cursor = statement.end;
  }
  output += code.slice(cursor);
  return `(async () => {${hoisted.join("")}\n${output}\n})()`;
}

export class Output {
  private chunks: string[] = [];
  private bytes = 0;
  private dropped = 0;

  private readonly limit: number;
  private readonly redact: (text: string) => string;

  constructor(limit: number, redact: (text: string) => string) {
    this.limit = limit;
    this.redact = redact;
  }

  write(raw: string): void {
    const text = this.redact(raw);
    const size = Buffer.byteLength(text);
    if (this.bytes + size <= this.limit) {
      this.chunks.push(text);
      this.bytes += size;
      return;
    }
    const room = this.limit - this.bytes;
    if (room > 0) {
      const head = Buffer.from(text).subarray(0, room).toString();
      this.chunks.push(head);
      this.bytes += Buffer.byteLength(head);
      this.dropped += size - Buffer.byteLength(head);
      return;
    }
    this.dropped += size;
  }

  line(text: string): void {
    this.write(`${text}\n`);
  }

  text(): string {
    const body = this.chunks.join("");
    if (this.dropped === 0) return body;
    return `${body}${body.endsWith("\n") ? "" : "\n"}…[output truncated: ${this.dropped} more bytes, limit ${this.limit}]\n`;
  }
}

export function format(value: unknown): string {
  if (typeof value === "string") return value;
  if (value instanceof Snapshot) return value.toString();
  return util.inspect(value, { depth: 4, breakLength: 120, maxStringLength: 4000, maxArrayLength: 200 });
}

export type Sandbox = {
  context: vm.Context;
  setOutput(output: Output | undefined): void;
  write(line: string): boolean;
};

export function createSandbox(name: string, globals: Record<string, unknown>, tabs: () => unknown[], late: (line: string) => void): Sandbox {
  let current: Output | undefined;
  const print = (prefix: string) => (...args: unknown[]) => {
    const line = prefix + args.map(format).join(" ");
    if (current === undefined) late(line);
    else current.line(line);
  };
  const consoleObject = { log: print(""), info: print(""), debug: print(""), warn: print("[warn] "), error: print("[error] ") };
  const sandboxObject: Record<string, unknown> = { ...globals, console: consoleObject };
  Object.defineProperty(sandboxObject, "tabs", { get: tabs, enumerable: true });
  const context = vm.createContext(sandboxObject, { name, codeGeneration: { strings: true, wasm: false } });
  return {
    context,
    setOutput(output) {
      current = output;
    },
    write(line) {
      if (current === undefined) return false;
      current.line(line);
      return true;
    },
  };
}

export type RunResult = { ok: boolean; error: string | null };

function describeError(error: unknown): string {
  if (typeof error === "object" && error !== null && "message" in error && "name" in error) {
    return `${String(error.name)}: ${String(error.message)}`;
  }
  return `thrown value: ${format(error)}`;
}

export async function execute(sandbox: Sandbox, code: string, output: Output, timeoutMs: number): Promise<RunResult> {
  let prepared: string;
  try {
    prepared = prepare(code);
  } catch (error) {
    return { ok: false, error: error instanceof Error ? `${error.name}: ${error.message}` : String(error) };
  }
  sandbox.setOutput(output);
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<RunResult>((resolve) => {
    timer = setTimeout(
      () => resolve({ ok: false, error: `run timed out after ${timeoutMs / 1000} s. Work it started may still be running in the session` }),
      timeoutMs,
    );
  });
  const run = (async (): Promise<RunResult> => {
    try {
      const script = new vm.Script(prepared, { filename: "run.js" });
      const value: unknown = await script.runInContext(sandbox.context, { timeout: timeoutMs });
      if (value !== undefined) output.line(format(value));
      return { ok: true, error: null };
    } catch (error) {
      return { ok: false, error: describeError(error) };
    }
  })();
  const result = await Promise.race([run, timeout]);
  clearTimeout(timer);
  sandbox.setOutput(undefined);
  return result;
}
