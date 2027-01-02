// run, exec, logs, top, kill

import { randomUUID } from "node:crypto"

import type { Command as SandboxCommand, SandboxRef } from "@crablethq/sdk"
import { Option, type Command } from "commander"

import { client } from "../client.ts"
import { CliError } from "../errors.ts"
import { findSandbox, SANDBOX } from "../find.ts"
import {
  follow,
  onStopSignal,
  signalExitCode,
  type StopSignal,
} from "../follow.ts"
import {
  bytes,
  details,
  ending,
  note,
  print,
  printJson,
  span,
  table,
  warn,
  write,
} from "../output.ts"
import { parseEnv, toCommand, WORKSPACE_DIR } from "../parse.ts"
import {
  addSandboxOptions,
  collect,
  SANDBOX_HELP,
  toCreateOptions,
  withSnapshot,
  type SandboxOptions,
} from "../sandbox-options.ts"
import { packFolder, uploadChunks, uploadFolder } from "../transfer.ts"

const RUN_TIMEOUT_SECONDS = 600

interface CommandOptions {
  env?: string[]
  cwd?: string
  stdin?: boolean
  json?: boolean
}

function addCommandOptions(command: Command): Command {
  return command
    .option(
      "-e, --env <KEY=value>",
      "set an environment variable, or pass on yours with just KEY (repeatable)",
      collect
    )
    .option("--cwd <folder>", `where it runs (default: ${WORKSPACE_DIR})`)
    .option("-i, --stdin", "read stdin to its end, and give it to the command")
}

/** Starts the command, with what is on stdin here if that was asked for. */
async function start(
  sandbox: SandboxRef,
  command: string,
  options: CommandOptions & { detach?: boolean },
  signal?: AbortSignal
): Promise<SandboxCommand> {
  if (options.stdin) {
    // Whoever feeds it may never close it.
    signal?.addEventListener("abort", () => process.stdin.destroy())
    const file = `/tmp/.crablet-stdin-${randomUUID()}`
    await uploadChunks(sandbox, process.stdin, file, { signal })
    // The shell keeps the file open, so its name can go right away.
    command = `exec <${file} && rm -f ${file} || exit\n${command}`
  }
  return sandbox.start(command, {
    signal,
    follow: !options.detach,
    cwd: options.cwd,
    env: options.env && parseEnv(options.env, process.env),
  })
}

interface RunOptions extends SandboxOptions, CommandOptions {
  upload?: string
  gitignore?: boolean
  keep?: boolean
}

async function run(words: string[], options: RunOptions) {
  // Everything that can be wrong is checked before there is a sandbox.
  const command = toCommand(words)
  const create = toCreateOptions(options, process.env)
  // It is thrown away, so it gets an end even when we can't delete it.
  if (!options.keep && create.idleTimeoutSeconds === undefined)
    create.timeoutSeconds ??= RUN_TIMEOUT_SECONDS
  if (options.env) parseEnv(options.env, process.env)
  if (options.gitignore && !options.upload)
    throw new CliError("--gitignore goes with --upload")
  const folder =
    options.upload === undefined
      ? undefined
      : await packFolder(options.upload, options)
  const crablet = await client()
  const input = await withSnapshot(crablet, create)

  // The first Ctrl-C goes to the command, so it can clean up and report. The
  // next one, or being told to stop, deletes the sandbox at once. After that,
  // one more leaves without waiting for the answer.
  const stop = new AbortController()
  let running: SandboxCommand | undefined
  let stopped: StopSignal | undefined
  let interrupted = false
  let sandbox: SandboxRef | undefined
  onStopSignal((signal) => {
    if (stopped) {
      if (sandbox) warn(`${sandbox.id} may still run.`)
      process.exit(signalExitCode(signal))
    }
    if (signal === "SIGINT" && running && !interrupted) {
      interrupted = true
      running.kill("SIGINT").catch(() => {})
      note("Interrupting. Press Ctrl-C again to delete the sandbox now.")
      return
    }
    stopped = signal
    stop.abort()
  })

  note("Starting a sandbox…")
  // Not aborted, because then nobody would know which sandbox to delete.
  const created = await crablet.sandboxes.create(input)
  sandbox = created
  let done = false
  try {
    stop.signal.throwIfAborted()
    if (folder) {
      note(`Copying ${options.upload} to ${WORKSPACE_DIR}…`)
      await uploadFolder(created, folder, WORKSPACE_DIR, stop.signal)
    }
    note(`Running in ${created.id}`)
    running = await start(created, command, options, stop.signal)
    const { json } = options
    const finished = await follow(created, running, {
      collect: json,
      signal: stop.signal,
    })
    if (json) await printJson({ sandboxId: created.id, ...finished })
    process.exitCode = finished.exitCode
    done = true
  } catch (error) {
    if (!stopped) throw error
    process.exitCode = signalExitCode(stopped)
  } finally {
    if (options.keep) {
      if (!done) await running?.kill("SIGKILL").catch(() => {})
      warn(`Kept ${created.id}. It ${ending(created.info)}.`)
    } else {
      await created.delete().catch((error: Error) => {
        warn(
          `Couldn't delete ${created.id}, which ${ending(created.info)}: ${error.message}`
        )
      })
    }
  }
}

interface ExecOptions extends CommandOptions {
  /** The sandbox, when it came before the options. */
  in?: string
  detach?: boolean
}

async function exec(words: string[], options: ExecOptions, self: Command) {
  const [id, ...rest] = options.in ? [options.in, ...words] : words
  if (!id) self.error("error: missing required argument 'sandbox'")
  if (!rest.length) self.error("error: missing required argument 'command'")
  const command = toCommand(rest)
  const sandbox = await findSandbox(id)

  if (options.detach) {
    const { id: commandId } = await start(sandbox, command, options)
    if (options.json) return printJson({ sandboxId: sandbox.id, commandId })
    note(`Follow it with: crablet logs -f ${sandbox.id} ${commandId}`)
    return print(commandId)
  }

  // It would run on without us, so what ends the CLI ends the command too. The
  // first signal lets it clean up and report. The next one forces it, and
  // doesn't wait for output that is still on its way.
  const stop = new AbortController()
  let running: SandboxCommand | undefined
  let stopped: StopSignal | undefined
  onStopSignal((signal) => {
    const again = stopped !== undefined
    stopped = signal
    if (!running) return stop.abort()
    if (!again && signal !== "SIGPIPE") {
      running.kill(signal === "SIGINT" ? signal : "SIGTERM").catch(() => {})
      return note("Stopping. Press Ctrl-C again to force it.")
    }
    running
      .kill("SIGKILL")
      .catch(() => {})
      .finally(() => stop.abort())
  })
  try {
    running = await start(sandbox, command, options, stop.signal)
    const { json } = options
    const finished = await follow(sandbox, running, {
      collect: json,
      signal: stop.signal,
    })
    if (json)
      await printJson({
        sandboxId: sandbox.id,
        commandId: running.id,
        ...finished,
      })
    process.exitCode = finished.exitCode
  } catch (error) {
    if (!stopped || !stop.signal.aborted) throw error
    process.exitCode = signalExitCode(stopped)
  }
}

async function logs(
  id: string,
  commandId: string,
  options: { follow?: boolean; json?: boolean }
) {
  const sandbox = await findSandbox(id)
  const command = sandbox.command(commandId)
  if (options.follow) {
    const finished = await follow(sandbox, command, { collect: options.json })
    if (options.json) await printJson({ commandId, ...finished })
    process.exitCode = finished.exitCode
    return
  }
  const { stdout, stderr, status, exitCode } = await command.get()
  if (options.json)
    return printJson({ commandId, status, exitCode, stdout, stderr })
  await write(process.stdout, stdout)
  await write(process.stderr, stderr)
  note(
    status === "exited"
      ? `It ended with exit code ${exitCode}.`
      : `It is ${status}.`
  )
}

async function top(id: string, { json }: { json?: boolean }) {
  const system = await (await findSandbox(id)).system()
  if (json) return printJson(system)
  const { cpu, memory, disk, processes, ports } = system
  const space = ({ usedBytes, totalBytes }: typeof memory) =>
    `${bytes(usedBytes)} of ${bytes(totalBytes)}`
  await print(
    details({
      CPU: `${Math.round(cpu.percent)}% of ${cpu.count} vCPU`,
      Memory: space(memory),
      Disk: space(disk),
      Up: span(system.uptimeSeconds * 1000),
      Ports:
        ports
          .map(({ port, localOnly }) =>
            localOnly ? `${port} (localhost only)` : port
          )
          .join(", ") || "none",
    })
  )
  await print("")
  const width = process.stdout.isTTY ? process.stdout.columns : Infinity
  const lines = table(
    ["PID", "USER", "CPU", "MEMORY", "COMMAND"],
    processes.map((process) => [
      String(process.pid),
      process.user,
      `${process.cpuPercent.toFixed(1)}%`,
      bytes(process.memoryBytes),
      process.command,
    ])
  )
  for (const line of lines.split("\n")) await print(line.slice(0, width))
}

async function kill(
  id: string,
  commandId: string,
  options: { signal: "SIGTERM" | "SIGINT" | "SIGKILL"; json?: boolean }
) {
  const sandbox = await findSandbox(id)
  if (/^\d+$/.test(commandId)) {
    const pid = Number(commandId)
    await sandbox.killProcess(pid, options.signal)
    if (options.json) return printJson({ pid, signal: options.signal })
    return note(`Sent ${options.signal} to process ${pid}.`)
  }
  const command = sandbox.command(commandId)
  const { status, exitCode } = await command.kill(options.signal)
  if (options.json) return printJson({ commandId, status, exitCode })
  if (status === "running") warn("It still runs. To force it: --signal SIGKILL")
  else
    note(`It ended${exitCode === null ? "" : ` with exit code ${exitCode}`}.`)
}

const COMMAND_HELP = `
The command:
  One argument is a line of shell: "npm ci && npm test".
  Several are a program and its arguments, passed on as they are: npm test -- --watch

Exit codes:
  The command's own. 125 when Crablet itself failed.`

export function addRunCommands(program: Command) {
  program.commandsGroup("Run commands:")
  addCommandOptions(
    addSandboxOptions(
      program
        .command("run")
        .summary("Run a command in a new sandbox, then delete the sandbox")
        .description(
          "Run a command in a new sandbox, with its output live, then delete the sandbox. The sandbox has 10 minutes, unless you say otherwise with --timeout. With --idle-timeout, it has as long as the command runs, up to 24 hours on Free."
        )
        .usage("[options] [--] <command...>")
        .argument("<command...>", "what to run")
        .passThroughOptions()
        .option("--upload <folder>", `copy a folder to ${WORKSPACE_DIR} first`)
        .option("--gitignore", "leave out what git ignores, and .git")
        .option(
          "--keep",
          "don't delete the sandbox at the end, but let it pause"
        )
    )
  )
    .option("--json", "print the exit code and output as JSON at the end")
    .addHelpText("after", COMMAND_HELP)
    .addHelpText("after", SANDBOX_HELP)
    .addHelpText(
      "after",
      `
Examples:
  crablet run -- python3 -c "print(6 * 7)"
  crablet run --upload . --gitignore "npm ci && npm test"
  crablet run -i -- python3 - < script.py`
    )
    .action(run)

  addCommandOptions(
    program
      .command("exec")
      .summary("Run a command in a sandbox you have")
      .description("Run a command in a sandbox you have, with its output live.")
      .usage("<sandbox> [options] [--] <command...>")
      .argument("[words...]")
      .passThroughOptions()
      .addOption(new Option("--in <sandbox>").hideHelp())
      .option("-d, --detach", "print the command's ID and don't wait for it")
  )
    .option("--json", "print the exit code and output as JSON at the end")
    .addHelpText("after", COMMAND_HELP)
    .addHelpText(
      "after",
      `
Examples:
  crablet exec sbx_7f3a -- npm test
  crablet exec sbx_7f3a -d -- npx vite --host --port 3000`
    )
    .action(exec)

  program
    .command("logs")
    .summary("Show the output of a command")
    .description(
      "Show the output of a command, also after it ended, as long as its sandbox runs.\n\nWithout --follow, that is the last 64 KiB of stdout and of stderr. With it, it is everything from the start, until the command ends, and the exit code is the command's."
    )
    .argument("<sandbox>", SANDBOX)
    .argument("<command>", "the command's ID, from exec --detach")
    .option("-f, --follow", "print everything, and wait until it ends")
    .option("--json", "print JSON, with the status and exit code")
    .addHelpText(
      "after",
      `
Examples:
  crablet logs sbx_7f3a exec_1b2c
  crablet logs -f sbx_7f3a exec_1b2c`
    )
    .action(logs)

  program
    .command("top")
    .summary("Show what a sandbox is doing")
    .description(
      "Show a sandbox's CPU, memory and disk, the ports that something listens on, and its processes, the busiest first. This doesn't count as using it, so it still pauses when idle."
    )
    .argument("<sandbox>", SANDBOX)
    .option("--json", "print JSON")
    .action(top)

  program
    .command("kill")
    .summary("Stop a command or a process")
    .description(
      "Stop a command and what it started, or any one process by its PID from crablet top. The sandbox carries on."
    )
    .argument("<sandbox>", SANDBOX)
    .argument("<command>", "the command's ID, from exec --detach, or a PID")
    .addOption(
      new Option("-s, --signal <signal>", "what to send")
        .choices(["SIGTERM", "SIGINT", "SIGKILL"])
        .default("SIGTERM")
    )
    .option("--json", "print JSON")
    .addHelpText(
      "after",
      `
Examples:
  crablet kill sbx_7f3a exec_1b2c
  crablet kill sbx_7f3a 1234 --signal SIGKILL`
    )
    .action(kill)
}

/** `exec <sandbox> --detach …` reads better, but everything behind the first
 * argument belongs to the command. So the sandbox goes in as an option. */
export function sandboxFirst(args: string[]): string[] {
  const [name, id, ...rest] = args
  return name === "exec" && id && !id.startsWith("-")
    ? [name, "--in", id, ...rest]
    : args
}
