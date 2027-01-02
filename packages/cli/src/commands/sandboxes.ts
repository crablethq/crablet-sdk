// create, list, get, fork, pause, resume, delete

import type {
  Crablet,
  CreateSandboxOptions,
  Sandbox,
  SandboxInfo,
} from "@crablethq/sdk"
import type { Command } from "commander"

import { CliError } from "../errors.ts"
import { client } from "../client.ts"
import { finder, findSandbox, liveSandboxes, SANDBOX } from "../find.ts"
import {
  details,
  ending,
  fromNow,
  note,
  print,
  printJson,
  span,
  table,
  warn,
} from "../output.ts"
import { parseEnv, parseLabels } from "../parse.ts"
import {
  addSandboxOptions,
  addTimeoutOptions,
  collect,
  SANDBOX_HELP,
  toCreateOptions,
  toTimeouts,
  withSnapshot,
  type SandboxOptions,
} from "../sandbox-options.ts"

interface Json {
  json?: boolean
}

const COUNT = [
  "-n, --count <count>",
  "how many, up to 100 (default: 1)",
] as const

function parseCount(count = "1"): number {
  if (!/^([1-9]\d?|100)$/.test(count))
    throw new CliError(`--count is a number from 1 to 100, not "${count}"`)
  return Number(count)
}

async function create(
  options: SandboxOptions & { count?: string; env?: string[] } & Json
) {
  const count = parseCount(options.count)
  const input = {
    ...toCreateOptions(options, process.env),
    ...(options.env && { env: parseEnv(options.env, process.env) }),
  }
  const crablet = await client()
  const start = await withSnapshot(crablet, input)
  note(count > 1 ? `Starting ${count} sandboxes…` : "Starting a sandbox…")
  const infos = await startAll(crablet, start, count)
  const [first] = infos as [SandboxInfo]
  // A list for everyone who says how many, even if that is 1.
  if (options.json) return printJson(options.count ? infos : first)
  note(`${count > 1 ? "They run, and each" : "It runs, and"} ${ending(first)}.`)
  await print(infos.map(({ id }) => id).join("\n"))
}

/** Before any of them starts, only to be deleted again. */
async function assertRoom(crablet: Crablet, count: number): Promise<void> {
  const { live, liveLimit } = await crablet.sandboxes.list()
  if (live + count > liveLimit)
    throw new CliError(
      `There is no room for ${count} more: ${live} of at most ${liveLimit} sandboxes are live`,
      "Pause or delete some, or start fewer."
    )
}

/** Starts all of them at once and, like a fork, leaves none if one can't. */
async function startAll(
  crablet: Crablet,
  options: CreateSandboxOptions,
  count: number
): Promise<SandboxInfo[]> {
  if (count > 1) await assertRoom(crablet, count)
  const results = await Promise.allSettled(
    Array.from({ length: count }, () => crablet.sandboxes.create(options))
  )
  const started: Sandbox[] = []
  const errors: unknown[] = []
  for (const result of results)
    if (result.status === "fulfilled") started.push(result.value)
    else errors.push(result.reason)
  if (!errors.length) return started.map(({ info }) => info)
  await Promise.all(
    started.map((sandbox) =>
      sandbox
        .delete()
        .catch(() => warn(`${sandbox.id} still runs. Delete it yourself.`))
    )
  )
  throw errors[0]
}

async function list(options: { all?: boolean; label?: string[] } & Json) {
  const labels = options.label && parseLabels(options.label)
  const crablet = await client()
  const found = options.all
    ? (await Array.fromAsync(crablet.sandboxes.all({ labels }))).map(
        ({ info }) => info
      )
    : await liveSandboxes(crablet, labels)
  if (options.json) return printJson(found)
  if (!found.length && labels) return warn("No sandbox has these labels.")
  if (!found.length)
    return warn(
      options.all
        ? "There are no sandboxes yet. Start one with: crablet create"
        : "No sandboxes are live. Start one with: crablet create"
    )
  await print(
    table(
      ["ID", "NAME", "STATUS", "IMAGE", "SIZE", "CREATED", "ENDS"],
      found.map((info) => [
        info.id,
        info.name ?? "-",
        info.status,
        info.image,
        info.size,
        fromNow(info.createdAt),
        ends(info),
      ])
    )
  )
}

function ends(info: SandboxInfo): string {
  const time = info.stoppedAt ?? info.expiresAt
  return time ? fromNow(time) : "-"
}

async function get(id: string, { json }: Json) {
  const info = await (await findSandbox(id)).get()
  if (json) return printJson(info)
  const { network } = info
  await print(
    details({
      ID: info.id,
      Name: info.name,
      Labels:
        Object.entries(info.labels ?? {})
          .map(([key, value]) => `${key}=${value}`)
          .join(", ") || null,
      Status: info.status + (info.stopReason ? ` (${info.stopReason})` : ""),
      Image: info.image,
      Size: info.size,
      User: info.user,
      Snapshot: info.snapshotId,
      Created: `${fromNow(info.createdAt)} (${info.createdAt})`,
      ...(info.stoppedAt
        ? { Ended: `${fromNow(info.stoppedAt)} (${info.stoppedAt})` }
        : info.expiresAt
          ? {
              // Once it is paused, only the end is left.
              ...(info.idleTimeoutSeconds &&
                info.timeoutSeconds &&
                info.status !== "paused" && {
                  Pauses: `after ${span(info.idleTimeoutSeconds * 1000)} without use`,
                }),
              Ends: `${fromNow(info.expiresAt)} (${info.expiresAt})`,
            }
          : { Pauses: ending(info).replace(/ pauses when idle|pauses /, "") }),
      Kept:
        info.kept && (info.kept === "memory" ? "files and memory" : "files"),
      "Allowed hosts": network?.allowedHosts
        ? network.allowedHosts.join(", ") || "none"
        : "all",
      Secrets:
        network?.secrets
          .map(
            ({ host, header, env }) =>
              `${header} for ${host}${env ? `, named ${env}` : ""}`
          )
          .join(", ") || null,
      "Managed by": info.managedBy,
    })
  )
}

async function fork(
  id: string,
  options: {
    count?: string
    name?: string
    timeout?: string
    idleTimeout?: string
  } & Json
) {
  const { name } = options
  const count = parseCount(options.count)
  const timeouts = toTimeouts(options)
  const sandbox = await findSandbox(id)
  note(`Forking ${sandbox.id}…`)
  const copies = await sandbox.fork({
    count,
    ...(name && { name }),
    ...timeouts,
  })
  const infos = copies.map(({ info }) => info)
  if (options.json) return printJson(infos)
  if (infos.some(({ kept }) => kept === "files"))
    warn("Only the files were copied. Start the servers again.")
  await print(infos.map((info) => info.id).join("\n"))
}

async function pause(id: string, { json }: Json) {
  const sandbox = await findSandbox(id)
  note("Saving it…")
  const info = await sandbox.pause()
  if (json) return printJson(info)
  // Another request may still be saving it.
  if (info.status !== "paused" || !info.expiresAt)
    return warn(`${info.id} is ${info.status}.`)
  warn(
    info.kept === "memory"
      ? `Paused ${info.id}, with what runs in it. It is kept until ${info.expiresAt.slice(0, 10)}.`
      : `Paused ${info.id}. Its files are kept until ${info.expiresAt.slice(0, 10)}, but what ran in it ended.`
  )
}

async function resume(
  id: string,
  options: { timeout?: string; idleTimeout?: string; restart?: boolean } & Json
) {
  const timeouts = toTimeouts(options)
  const { restart } = options
  const info = await (await findSandbox(id)).resume({ ...timeouts, restart })
  if (options.json) return printJson(info)
  // One that runs already keeps the timeout it had.
  const ignored = Object.entries(timeouts).some(
    ([name, seconds]) => info[name as keyof typeof timeouts] !== seconds
  )
  warn(
    ignored
      ? `${info.id} was running already, so its timeout is the one it had. It ${ending(info)}.`
      : `Resumed ${info.id}. It ${ending(info)}.`
  )
}

async function remove(ids: string[], { json }: Json) {
  const find = finder(await client())
  // All of them are found before the first is deleted.
  const found = await Promise.allSettled(ids.map(find))
  const results = await Promise.allSettled(
    found.map((one) =>
      one.status === "fulfilled"
        ? one.value.delete()
        : Promise.reject(one.reason)
    )
  )
  const deleted: SandboxInfo[] = []
  for (const [i, result] of results.entries()) {
    if (result.status === "fulfilled") {
      deleted.push(result.value)
      if (!json) warn(`Deleted ${result.value.id}`)
    } else if (ids.length > 1) {
      const { message, hint } = result.reason
      warn(`${ids[i]}: ${message}${hint ? `. ${hint}` : ""}`)
      process.exitCode = 1
    } else throw result.reason
  }
  if (json) await printJson(deleted)
}

export function addSandboxCommands(program: Command) {
  program.commandsGroup("Sandboxes:")
  addSandboxOptions(
    program
      .command("create")
      .summary("Start a sandbox or several, and print their IDs")
      .description(
        "Start a sandbox, and print its ID when it runs.\n\nAfter 10 minutes without use it pauses, and the next command resumes it. Running commands and an open shell count as use, but a server that nobody visits doesn't. With --timeout, it runs until it is deleted at that time, and pauses before only with --idle-timeout too. The ci image always has a timeout, 10m by default.\n\nWith --count, it starts several that are alike, and prints an ID on each line. If one of them can't start, none stays."
      )
      .option(...COUNT)
      .option(
        "-e, --env <KEY=value>",
        "an environment variable of everything that runs in it, or pass on yours with just KEY (repeatable)",
        collect
      )
  )
    .option("--json", "print JSON")
    .addHelpText("after", SANDBOX_HELP)
    .addHelpText(
      "after",
      `
Examples:
  id=$(crablet create --size medium)
  crablet create --image ci --timeout 1h
  for id in $(crablet create --count 3); do crablet exec -d $id ./try.sh; done
  crablet create --snapshot snap_5e2d --allow-host registry.npmjs.org`
    )
    .action(create)
  program
    .command("list")
    .alias("ls")
    .description("List the sandboxes that haven't stopped")
    .option("-a, --all", "also the ones that stopped")
    .option(
      "--label <key=value>",
      "only the ones with this label (repeatable)",
      collect
    )
    .option("--json", "print JSON")
    .action(list)
  program
    .command("get")
    .description("Show one sandbox")
    .argument("<sandbox>", SANDBOX)
    .option("--json", "print JSON")
    .action(get)
  addTimeoutOptions(
    program
      .command("fork")
      .summary("Start copies of a sandbox, with what runs in it")
      .description(
        "Start copies of a sandbox, all from the same moment, and print their IDs. Its files are in each of them, and what runs in it goes on there too. The sandbox itself keeps running, or stays paused, but its open shells and SSH connections end. Connect again to go on in them.\n\nWithout a timeout, the copies have the sandbox's."
      )
      .argument("<sandbox>", SANDBOX)
      .option(...COUNT)
      .option(
        "--name <name>",
        "the name of every copy (default: the sandbox's)"
      )
  )
    .option("--json", "print JSON")
    .addHelpText(
      "after",
      `
Examples:
  crablet fork web --name experiment
  for id in $(crablet fork web --count 3); do crablet exec -d $id ./try.sh; done`
    )
    .action(fork)
  program
    .command("pause")
    .summary("Save a sandbox with what runs in it, and stop it")
    .description(
      "Save a sandbox's files and memory and stop it, to go on later under the same ID. It is kept for 30 days. The next command resumes it, and its programs go on where they were."
    )
    .argument("<sandbox>", SANDBOX)
    .option("--json", "print JSON")
    .action(pause)
  addTimeoutOptions(
    program
      .command("resume")
      .summary("Let a paused sandbox go on")
      .description(
        "Let a paused sandbox go on where it was. exec, shell, cp and the like do it too, so this is for having it ready, or for another timeout than it had."
      )
      .argument("<sandbox>", SANDBOX)
      .option(
        "--restart",
        "start it with its files only, even if its programs could go on"
      )
  )
    .option("--json", "print JSON")
    .action(resume)
  program
    .command("delete")
    .alias("rm")
    .description("Delete sandboxes, with everything in them")
    .argument("<sandbox...>", "their names or IDs, or how the IDs start")
    .option("--json", "print JSON")
    .action(remove)
}
