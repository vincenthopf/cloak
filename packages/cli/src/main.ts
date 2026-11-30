import fs from "node:fs";
import { closest, parse } from "./args.ts";
import { clientConfigFile } from "./client.ts";
import { commands, type Command } from "./commands.ts";
import { CliError } from "./errors.ts";
import { writeErr, writeOut } from "./output.ts";

const version = "2.0.0-dev";

function overview(): string {
  const configured = process.env.CLOAK_URL ?? (fs.existsSync(clientConfigFile) ? `config ${clientConfigFile}` : "not configured");
  const width = Math.max(...commands.map((command) => `${command.path.join(" ")} ${command.args}`.trim().length));
  return [
    `cloak ${version} | browser sessions for agents on a cloakd host`,
    `server: ${configured}${process.env.CLOAK_SESSION === undefined ? "" : ` | session: ${process.env.CLOAK_SESSION}`}`,
    "",
    ...commands.map((command) => `${`${command.path.join(" ")} ${command.args}`.trim().padEnd(width)}   ${command.summary}`),
    "",
    "cloak <command> --help for flags and examples. Start with cloak guide.",
  ].join("\n");
}

function helpText(command: Command): string {
  return [`cloak ${command.path.join(" ")} ${command.args}`.trim(), "", command.help].join("\n");
}

function startsWith(command: Command, argv: string[], length: number): boolean {
  return command.path.length >= length && command.path.slice(0, length).every((part, index) => argv[index] === part);
}

function findCommand(argv: string[]): { command: Command; rest: string[] } {
  let depth = 0;
  while (commands.some((command) => command.path.length > depth && startsWith(command, argv, depth + 1))) {
    depth += 1;
    const exact = commands.find((command) => command.path.length === depth && startsWith(command, argv, depth));
    if (exact !== undefined) return { command: exact, rest: argv.slice(depth) };
  }
  const typed = argv.slice(0, depth).join(" ");
  const options = [...new Set(commands.filter((command) => command.path.length > depth && startsWith(command, argv, depth)).map((command) => command.path[depth] ?? ""))];
  const next = argv[depth];
  if (depth > 0 && (next === undefined || next === "--help" || next === "-h")) {
    throw new CliError(2, "missing_command", `${typed} needs one of: ${options.join(", ")}`);
  }
  const match = closest(next ?? "", options);
  const full = depth === 0 ? (next ?? "") : `${typed} ${next ?? ""}`;
  const suggestion = match === undefined ? undefined : depth === 0 ? match : `${typed} ${match}`;
  throw new CliError(2, "unknown_command", `unknown command ${full}${suggestion === undefined ? "" : ` | closest: ${suggestion}`}`, suggestion === undefined ? {} : { data: { closest: suggestion } });
}

async function main(argv: string[]): Promise<number> {
  const wantsJson = argv.includes("--json") || argv.some((token) => token.startsWith("--json="));
  try {
    if (argv.length === 0) {
      writeOut(overview());
      return 0;
    }
    if (argv[0] === "--version" || argv[0] === "-V") {
      writeOut(`cloak ${version}`);
      return 0;
    }
    if (argv[0] === "--help" || argv[0] === "-h" || argv[0] === "help") {
      writeOut(overview());
      return 0;
    }
    const { command, rest } = findCommand(argv);
    const parsed = parse(rest, command.flags, command.jsonFields);
    if (parsed.flags.get("help") === true) {
      writeOut(helpText(command));
      return 0;
    }
    return await command.run(parsed);
  } catch (error) {
    if (!(error instanceof CliError)) throw error;
    if (wantsJson) {
      writeErr(JSON.stringify({ status: "error", reason: error.reason, message: error.message, retryable: error.retryable, data: error.data }));
    } else writeErr(error.message);
    return error.exitCode;
  }
}

process.exitCode = await main(process.argv.slice(2));
