// snapshot create, list, delete

import { text } from "node:stream/consumers"

import type { SnapshotInfo } from "@crablethq/sdk"
import type { Command } from "commander"

import { client } from "../client.ts"
import { CliError } from "../errors.ts"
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

interface CreateOptions extends Json {
  name?: string
  fromImage?: string
  username?: string
  passwordStdin?: boolean
}

async function create(id: string | undefined, options: CreateOptions) {
  const { fromImage, name, username, passwordStdin } = options
  if (!id === !fromImage)
    throw new CliError(
      "Say what to make it from",
      "With a sandbox's ID or name, or with --from-image and a Docker image."
    )
  if (!username !== !passwordStdin || (username && !fromImage))
    throw new CliError(
      "--username and --password-stdin go together, with --from-image"
    )
  const info = id
    ? await fromSandbox(id, name)
    : await fromDockerImage(fromImage!, name, username)
  if (options.json) return printJson(info)
  note(`Start one from it with: crablet create --snapshot ${info.id}`)
  await print(info.id)
}

async function fromSandbox(id: string, name?: string) {
  const sandbox = await findSandbox(id)
  note("Saving its files…")
  return sandbox.snapshot({ name })
}

async function fromDockerImage(
  image: string,
  name?: string,
  username?: string
) {
  const crablet = await client()
  const password = username && (await text(process.stdin)).trim()
  if (username && !password)
    throw new CliError("There is no password on the standard input")
  const { id } = await crablet.snapshots.createFromImage(image, {
    name,
    ...(username && password && { registry: { username, password } }),
  })
  note(`Making ${id} from ${image}. This can take some minutes…`)
  return crablet.snapshots.waitUntilReady(id)
}

async function list({ json }: Json) {
  const crablet = await client()
  const found: SnapshotInfo[] = await Array.fromAsync(crablet.snapshots.all())
  if (json) return printJson(found)
  if (!found.length) return warn("There are no snapshots.")
  await print(
    table(
      ["ID", "NAME", "STATUS", "SIZE", "FILES", "CREATED", "EXPIRES"],
      found.map((info) => [
        info.id,
        info.name ?? "-",
        info.status,
        ...(info.status === "ready"
          ? [info.size, bytes(info.sizeBytes)]
          : ["-", "-"]),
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
    .summary("Save a sandbox's files, or a Docker image's, to start others")
    .description(
      "Save a sandbox's files, or those of a Docker image, and start any number of sandboxes from them. A snapshot is kept for 30 days after its last use."
    )
    .addHelpText(
      "after",
      `
Examples:
  crablet snapshot create sbx_7f3a --name "dependencies installed"
  crablet snapshot create --from-image python:3.13-slim --name python
  gh auth token | crablet snapshot create --from-image ghcr.io/acme/app:1.4 \\
    --username acme-bot --password-stdin
  crablet run --snapshot snap_5e2d npm test`
    )
  snapshot
    .command("create")
    .description(
      "Save the files of a sandbox or of a Docker image, and print the snapshot's ID"
    )
    .argument("[sandbox]", SANDBOX)
    .option("--name <name>", "a name to tell it apart by")
    .option(
      "--from-image <image>",
      "a Docker image based on Debian, Ubuntu or Alpine. A large sandbox pulls it, which costs as any other"
    )
    .option("--username <name>", "for the registry of a private image")
    .option(
      "--password-stdin",
      "read its password or token from the standard input"
    )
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
