// snapshot create, list, delete

import type { SnapshotInfo } from "@crablethq/sdk"
import type { Command } from "commander"

import { client } from "../client.ts"
import { findSandbox, SANDBOX } from "../find.ts"
import {
  bytes,
  fromNow,
  note,
  print,
  printJson,
  table,
  warn,
} from "../output.ts"

interface Json {
  json?: boolean
}

async function create(id: string, options: { name?: string } & Json) {
  const sandbox = await findSandbox(id)
  note("Saving its files…")
  const info = await sandbox.snapshot({ name: options.name })
  if (options.json) return printJson(info)
  note(`Start one from it with: crablet create --snapshot ${info.id}`)
  await print(info.id)
}

async function list({ json }: Json) {
  const crablet = await client()
  const found: SnapshotInfo[] = await Array.fromAsync(crablet.snapshots.all())
  if (json) return printJson(found)
  if (!found.length) return warn("There are no snapshots.")
  await print(
    table(
      ["ID", "NAME", "SIZE", "FILES", "CREATED", "EXPIRES"],
      found.map((info) => [
        info.id,
        info.name ?? "-",
        info.size,
        bytes(info.sizeBytes),
        fromNow(info.createdAt),
        fromNow(info.expiresAt),
      ])
    )
  )
}

async function remove(ids: string[]) {
  const crablet = await client()
  for (const id of ids) {
    await crablet.snapshots.delete(id)
    warn(`Deleted ${id}`)
  }
}

export function addSnapshotCommands(program: Command) {
  const snapshot = program
    .command("snapshot")
    .summary("Save a sandbox's files, to start others from them")
    .description(
      "Save a sandbox's files, and start any number of sandboxes from them. A snapshot is kept for 30 days after its last use."
    )
    .addHelpText(
      "after",
      `
Examples:
  crablet snapshot create sbx_7f3a --name "dependencies installed"
  crablet run --snapshot snap_5e2d npm test`
    )
  snapshot
    .command("create")
    .description("Save a sandbox's files, and print the snapshot's ID")
    .argument("<sandbox>", SANDBOX)
    .option("--name <name>", "a name to tell it apart by")
    .option("--json", "print JSON")
    .action(create)
  snapshot
    .command("list")
    .alias("ls")
    .description("List the snapshots")
    .option("--json", "print JSON")
    .action(list)
  snapshot
    .command("delete")
    .alias("rm")
    .description("Delete snapshots. Sandboxes that started from them go on")
    .argument("<snapshot...>", "their IDs")
    .action(remove)
}
