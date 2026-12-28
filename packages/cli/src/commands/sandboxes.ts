// create, list, get, pause, resume, delete

import type { SandboxInfo } from "@crablethq/sdk"
import type { Command } from "commander"

import { client } from "../client.ts"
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
  type SandboxOptions,
} from "../sandbox-options.ts"

interface Json {
  json?: boolean
}

async function create(options: SandboxOptions & Json) {
  const input = toCreateOptions(options, process.env)
  const crablet = await client()
  note("Starting a sandbox…")
  const { info } = await crablet.sandboxes.create(input)
  if (options.json) return printJson(info)
  note(`It runs, and ${ending(info)}.`)
  await print(info.id)
}

/** The API sorts by status with the stopped ones last. */
async function list(options: { all?: boolean } & Json) {
  const crablet = await client()
  const found: SandboxInfo[] = []
  const sandboxes = crablet.sandboxes.all(
    options.all ? {} : { sort: "status", order: "asc" }
  )
  for await (const { info } of sandboxes) {
    if (!options.all && info.status === "stopped") break
    found.push(info)
  }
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
  const info = await (await client()).sandbox(id).get()
  if (json) return printJson(info)
  const { network } = info
  await print(
    details({
      ID: info.id,
      Name: info.name,
      Status: info.status + (info.stopReason ? ` (${info.stopReason})` : ""),
      Image: info.image,
      Size: info.size,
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
  note("Saving its files…")
  const info = await (await client()).sandbox(id).pause()
  if (json) return printJson(info)
  // Another request may still be saving them.
  if (info.status !== "paused" || !info.expiresAt)
    return warn(`${id} is ${info.status}.`)
  warn(`Paused ${id}. Its files are kept until ${info.expiresAt.slice(0, 10)}.`)
}

async function resume(
  id: string,
  options: { timeout?: string; idleTimeout?: string } & Json
) {
  const timeouts = toTimeouts(options)
  const info = await (await client()).sandbox(id).resume(timeouts)
  if (options.json) return printJson(info)
  // One that runs already keeps the timeout it had.
  const ignored = Object.entries(timeouts).some(
    ([name, seconds]) => info[name as keyof typeof timeouts] !== seconds
  )
  warn(
    ignored
      ? `${id} was running already, so its timeout is the one it had. It ${ending(info)}.`
      : `Resumed ${id}. It ${ending(info)}.`
  )
}

async function remove(ids: string[], { json }: Json) {
  const crablet = await client()
  const results = await Promise.allSettled(
    ids.map((id) => crablet.sandbox(id).delete())
  )
  const deleted: SandboxInfo[] = []
  for (const [i, result] of results.entries()) {
    if (result.status === "fulfilled") {
      deleted.push(result.value)
      if (!json) warn(`Deleted ${ids[i]}`)
    } else if (ids.length > 1) {
      warn(`${ids[i]}: ${result.reason.message}`)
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
        "Start a sandbox, and print its ID when it runs.\n\nAfter 10 minutes without use it pauses, and the next command resumes it. Running commands and an open shell count as use. With --timeout, it is deleted at that time instead. The ci image always has a timeout, 10m by default."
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
    .argument("<sandbox>", "the sandbox's ID")
    .option("--json", "print JSON")
    .action(get)
  program
    .command("pause")
    .summary("Save a sandbox's files and stop it")
    .description(
      "Save a sandbox's files and stop it, to go on later under the same ID. Its commands and servers end. The files are kept for 30 days. The next command resumes it."
    )
    .argument("<sandbox>", "the sandbox's ID")
    .option("--json", "print JSON")
    .action(pause)
  addTimeoutOptions(
    program
      .command("resume")
      .summary("Start a paused sandbox again from its files")
      .description(
        "Start a paused sandbox again from its files. exec, shell, cp and the like do it too, so this is for having it ready, or for another timeout than it had."
      )
      .argument("<sandbox>", "the sandbox's ID")
  )
    .option("--json", "print JSON")
    .action(resume)
  program
    .command("delete")
    .alias("rm")
    .description("Delete sandboxes, with everything in them")
    .argument("<sandbox...>", "their IDs")
    .option("--json", "print JSON")
    .action(remove)
}
