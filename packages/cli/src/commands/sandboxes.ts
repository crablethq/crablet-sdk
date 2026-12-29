// create, list, get, pause, resume, delete

import type { SandboxInfo } from "@crablethq/sdk"
import type { Command } from "commander"

import { client } from "../client.ts"
import { finder, findSandbox, liveSandboxes, SANDBOX } from "../find.ts"
import {
  details,
  ending,
  fromNow,
  note,
  print,
  printJson,
  table,
  warn,
} from "../output.ts"
import {
  addSandboxOptions,
  addTimeoutOptions,
  SANDBOX_HELP,
  toCreateOptions,
  toTimeouts,
  withSnapshot,
  type SandboxOptions,
} from "../sandbox-options.ts"

interface Json {
  json?: boolean
}

async function create(options: SandboxOptions & Json) {
  const input = toCreateOptions(options, process.env)
  const crablet = await client()
  const start = await withSnapshot(crablet, input)
  note("Starting a sandbox…")
  const { info } = await crablet.sandboxes.create(start)
  if (options.json) return printJson(info)
  note(`It runs, and ${ending(info)}.`)
  await print(info.id)
}

async function list(options: { all?: boolean } & Json) {
  const crablet = await client()
  const found = options.all
    ? (await Array.fromAsync(crablet.sandboxes.all())).map(({ info }) => info)
    : await liveSandboxes(crablet)
  if (options.json) return printJson(found)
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
      Status: info.status + (info.stopReason ? ` (${info.stopReason})` : ""),
      Image: info.image,
      Size: info.size,
      User: info.user,
      Snapshot: info.snapshotId,
      Created: `${fromNow(info.createdAt)} (${info.createdAt})`,
      ...(info.stoppedAt
        ? { Ended: `${fromNow(info.stoppedAt)} (${info.stoppedAt})` }
        : info.expiresAt
          ? { Ends: `${fromNow(info.expiresAt)} (${info.expiresAt})` }
          : { Pauses: ending(info).replace("pauses ", "") }),
      "Allowed hosts": network?.allowedHosts
        ? network.allowedHosts.join(", ") || "none"
        : "all",
      Secrets:
        network?.secrets
          .map(({ host, header }) => `${header} for ${host}`)
          .join(", ") || null,
      "Managed by": info.managedBy,
    })
  )
}

async function pause(id: string, { json }: Json) {
  const sandbox = await findSandbox(id)
  note("Saving its files…")
  const info = await sandbox.pause()
  if (json) return printJson(info)
  // Another request may still be saving them.
  if (info.status !== "paused" || !info.expiresAt)
    return warn(`${info.id} is ${info.status}.`)
  warn(
    `Paused ${info.id}. Its files are kept until ${info.expiresAt.slice(0, 10)}.`
  )
}

async function resume(
  id: string,
  options: { timeout?: string; idleTimeout?: string } & Json
) {
  const timeouts = toTimeouts(options)
  const info = await (await findSandbox(id)).resume(timeouts)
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
      .summary("Start a sandbox, and print its ID")
      .description(
        "Start a sandbox, and print its ID when it runs.\n\nAfter 10 minutes without use it pauses, and the next command resumes it. Running commands and an open shell count as use, but a server that nobody visits doesn't. With --timeout, it is deleted at that time instead. The ci image always has a timeout, 10m by default."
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
  crablet create --snapshot snap_5e2d --allow-host registry.npmjs.org`
    )
    .action(create)
  program
    .command("list")
    .alias("ls")
    .description("List the sandboxes that haven't stopped")
    .option("-a, --all", "also the ones that stopped")
    .option("--json", "print JSON")
    .action(list)
  program
    .command("get")
    .description("Show one sandbox")
    .argument("<sandbox>", SANDBOX)
    .option("--json", "print JSON")
    .action(get)
  program
    .command("pause")
    .summary("Save a sandbox's files and stop it")
    .description(
      "Save a sandbox's files and stop it, to go on later under the same ID. Its commands and servers end. The files are kept for 30 days. The next command resumes it."
    )
    .argument("<sandbox>", SANDBOX)
    .option("--json", "print JSON")
    .action(pause)
  addTimeoutOptions(
    program
      .command("resume")
      .summary("Start a paused sandbox again from its files")
      .description(
        "Start a paused sandbox again from its files. exec, shell, cp and the like do it too, so this is for having it ready, or for another timeout than it had."
      )
      .argument("<sandbox>", SANDBOX)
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
