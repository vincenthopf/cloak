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

function findCommand(argv: string[]): { command: Command; rest: string[] } {
  const [first, second] = argv;
  const groups = [...new Set(commands.map((command) => command.path[0] ?? ""))];
  const top = commands.find((command) => command.path.length === 1 && command.path[0] === first);
  if (top !== undefined) return { command: top, rest: argv.slice(1) };
  if (first === undefined || !groups.includes(first)) {
    const match = closest(first ?? "", groups);
    throw new CliError(2, "unknown_command", `unknown command ${first ?? ""}${match === undefined ? "" : ` | closest: ${match}`}`, match === undefined ? {} : { data: { closest: match } });
  }
  const verbs = commands.filter((command) => command.path[0] === first).map((command) => command.path[1] ?? "");
  const nested = commands.find((command) => command.path[0] === first && command.path[1] === second);
  if (nested === undefined) {
    if (second === undefined || second === "--help" || second === "-h") {
      throw new CliError(2, "missing_command", `${first} needs a verb: ${verbs.join(", ")}`);
    }
    const match = closest(second, verbs);
    throw new CliError(2, "unknown_command", `unknown command ${first} ${second}${match === undefined ? "" : ` | closest: ${first} ${match}`}`, match === undefined ? {} : { data: { closest: `${first} ${match}` } });
  }
  return { command: nested, rest: argv.slice(2) };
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
