#!/usr/bin/env node
import { ApiError, CrabletError } from "@crablethq/sdk"
import { Command, CommanderError } from "commander"

import { addAccountCommands } from "./commands/account.ts"
import { addFileCommands } from "./commands/files.ts"
import { addHelpCommands } from "./commands/help.ts"
import { addOrcaCommands } from "./commands/orca.ts"
import { addPreviewCommands } from "./commands/previews.ts"
import { addRunCommands, sandboxFirst } from "./commands/run.ts"
import { addSandboxCommands } from "./commands/sandboxes.ts"
import { addShellCommand } from "./commands/shell.ts"
import { addSnapshotCommands } from "./commands/snapshots.ts"
import { addSshCommands } from "./commands/ssh.ts"
import { addT3Command } from "./commands/t3.ts"
import { addTaskCommand } from "./commands/task.ts"
import { addUpdateCommand } from "./commands/update.ts"
import { CliError } from "./errors.ts"
import { onReaderLeft } from "./follow.ts"
import { VERSION } from "./version.ts"

const HINTS: Record<string, string> = {
  unauthorized: "Run crablet login again, or check CRABLET_API_KEY.",
  payment_required: "Add credit at https://crablet.dev/dashboard/billing.",
  sandbox_limit_reached: "See what is live with crablet list.",
  file_exists: "crablet file move --overwrite replaces it.",
  sandbox_not_paused: "See its status with crablet get.",
  sandbox_not_running:
    "See its status with crablet get. If it is paused: crablet resume.",
}

const program = new Command("crablet")
  .description("Linux sandboxes in the cloud, for you and your agents.")
  .usage("<command> [options]")
  .version(VERSION, "-v, --version")
  .enablePositionalOptions()
  .showSuggestionAfterError()
  // help.ts has one.
  .helpCommand(false)
  // Without each command's options, the list has room for what they do.
  .configureHelp({
    subcommandTerm: (command) =>
      [command.name(), ...command.aliases()].join(", "),
  })
  .exitOverride()
  .addHelpText(
    "after",
    `
Start here:
  crablet login
  crablet run -- python3 -c "print(6 * 7)"
  crablet run --upload . "npm ci && npm test"

Keep a sandbox around:
  crablet create --name web
  crablet exec web -- git clone https://github.com/you/project
  crablet shell web
  crablet delete web

Give an agent its own machine, to connect your editor to:
  crablet task fix-login --repo you/project

A sandbox goes by its name, its ID or how the ID starts, such as sbx_7f3a.

For a command's options and examples: crablet help <command>
In CI, set CRABLET_API_KEY instead of signing in. Docs: https://docs.crablet.dev`
  )
addRunCommands(program)
addShellCommand(program)
addTaskCommand(program)
addT3Command(program)
addOrcaCommands(program)
addSshCommands(program)
addSandboxCommands(program)
addSnapshotCommands(program)
addFileCommands(program)
addPreviewCommands(program)
addAccountCommands(program)
addUpdateCommand(program)
addHelpCommands(program)

process.stdout.on("error", (error: NodeJS.ErrnoException) => {
  if (error.code !== "EPIPE") throw error
  onReaderLeft()
})

const args = process.argv.slice(2)

/**
 * `run`, `exec` and `logs -f` end with the command's own exit code, so theirs
 * has to be one that few programs use. It is the one `docker run` has. `ssh`
 * has its own.
 */
const failed = ["run", "exec", "logs"].includes(args[0] ?? "")
  ? 125
  : args[0] === "ssh"
    ? 255
    : 1

try {
  await program.parseAsync(sandboxFirst(args), { from: "user" })
} catch (error) {
  if (error instanceof CommanderError) {
    // It printed the help, the version or what is wrong already.
    process.exitCode = error.exitCode && (failed === 1 ? 2 : failed)
  } else if (error instanceof CliError || error instanceof CrabletError) {
    const isKey = error instanceof ApiError && error.code === "unauthorized"
    console.error(
      `Error: ${isKey ? "Your API key doesn't work" : error.message}`
    )
    const hint =
      error instanceof CliError
        ? error.hint
        : error instanceof ApiError && HINTS[error.code ?? ""]
    if (hint) console.error(hint)
    process.exitCode = failed
  } else {
    console.error(error)
    process.exitCode = failed
  }
}
