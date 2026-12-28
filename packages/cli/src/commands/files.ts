// cp, file list, cat, mkdir, move, delete

import { createWriteStream } from "node:fs"
import { stat } from "node:fs/promises"
import path from "node:path"

import { ApiError, type FileInfo } from "@crablethq/sdk"
import type { Command } from "commander"

import { client } from "../client.ts"
import { CliError } from "../errors.ts"
import {
  bytes,
  fromNow,
  note,
  print,
  printJson,
  table,
  warn,
} from "../output.ts"
import { isContents, parseLocation, type Location } from "../parse.ts"
import {
  downloadFile,
  downloadFolder,
  kindOf,
  packFolder,
  uploadChunks,
  uploadFile,
  uploadFolder,
} from "../transfer.ts"

type Here = Extract<Location, { sandboxId: null }>
type There = Exclude<Location, Here>

async function cp(from: string, to: string, options: { gitignore?: boolean }) {
  const source = parseLocation(from)
  const target = parseLocation(to)
  if (source.sandboxId === null && target.sandboxId !== null)
    await upload(source.path, target, options)
  else if (source.sandboxId !== null && target.sandboxId === null)
    await download(source, target.path, options)
  else
    throw new CliError(
      source.sandboxId === null
        ? "One of the two has to be in a sandbox"
        : "One of the two has to be here, not in a sandbox",
      "Write a path in a sandbox like sbx_7f3a9c2e41b85d06a1f4e93b:/workspace/app.py"
    )
}

async function upload(
  source: string,
  target: There,
  { gitignore }: { gitignore?: boolean }
) {
  const sandbox = (await client()).sandbox(target.sandboxId)
  if (source === "-") {
    if (target.isFolder) throw new CliError("Name the file to write stdin to")
    return uploadChunks(sandbox, process.stdin, target.path)
  }
  const info = await stat(source).catch(() => null)
  if (!info) throw new CliError(`There is no file ${source}`)
  if (gitignore && !info.isDirectory())
    throw new CliError("--gitignore is for copying a folder")
  // Checked before anything is asked of the sandbox.
  const packed = info.isDirectory()
    ? await packFolder(source, { gitignore })
    : null

  const kind = await kindOf(sandbox, target.path)
  const into = kind === "folder" || (target.isFolder && !packed)
  const goal =
    into && !isContents(source)
      ? path.posix.join(target.path, path.basename(path.resolve(source)))
      : target.path
  if (packed) await uploadFolder(sandbox, packed, goal)
  else await uploadFile(sandbox, source, goal)
  note(`Copied to ${goal}`)
}

async function download(
  source: There,
  target: string,
  { gitignore }: { gitignore?: boolean }
) {
  if (gitignore) throw new CliError("--gitignore only works for uploads")
  const sandbox = (await client()).sandbox(source.sandboxId)
  if (target === "-") return downloadFile(sandbox, source.path, process.stdout)

  const kind = await kindOf(sandbox, source.path)
  if (!kind) throw new CliError(`There is no ${source.path} in the sandbox`)
  const info = await stat(target).catch(() => null)
  if (kind === "folder" && info && !info.isDirectory())
    throw new CliError(`${target} is a file, so a folder can't go there`)
  const into = info?.isDirectory() || (/[/\\]$/.test(target) && kind === "file")
  if (into && !info) throw new CliError(`There is no folder ${target}`)
  const goal =
    into && !source.isContents
      ? path.join(target, path.posix.basename(source.path))
      : target
  if (kind === "folder") await downloadFolder(sandbox, source.path, goal)
  else await downloadFile(sandbox, source.path, createWriteStream(goal))
  note(`Copied to ${goal}`)
}

interface Json {
  json?: boolean
}

/** A path that has to be in a sandbox, for the commands that work there. */
function there(text: string): There {
  const location = parseLocation(text)
  if (location.sandboxId === null)
    throw new CliError(
      `"${text}" doesn't say which sandbox`,
      "Write a path in a sandbox like sbx_7f3a9c2e41b85d06a1f4e93b:/workspace/app.py"
    )
  return location
}

async function list(target: string, { json }: Json) {
  // Without a path, it is what is in /workspace.
  const { sandboxId, path } = there(
    target.includes(":") ? target : `${target}:`
  )
  const { files } = (await client()).sandbox(sandboxId)
  const listing = await files.list(path).catch(async (error) => {
    if (!(error instanceof ApiError) || error.code !== "invalid_request")
      throw error
    // It may be a file, which ls shows too.
    const info = await files.info(path)
    if (info.type === "directory") throw error
    return { path, entries: [info], truncated: false }
  })
  if (json) return printJson(listing)
  if (!listing.entries.length) return warn(`${path} is empty.`)
  await print(filesTable(listing.entries))
  if (listing.truncated)
    warn(`There is more. These are the first ${listing.entries.length}.`)
}

const filesTable = (files: FileInfo[]) =>
  table(
    ["MODE", "SIZE", "MODIFIED", "NAME"],
    files.map((file) => [
      file.mode,
      file.size === null ? "-" : bytes(file.size),
      fromNow(file.modifiedAt),
      file.name +
        (file.type === "directory" ? "/" : "") +
        (file.linkTarget === null ? "" : ` -> ${file.linkTarget}`),
    ])
  )

async function cat(target: string) {
  const { sandboxId, path } = there(target)
  await downloadFile((await client()).sandbox(sandboxId), path, process.stdout)
}

async function mkdir(target: string) {
  const { sandboxId, path } = there(target)
  await (await client()).sandbox(sandboxId).files.mkdir(path)
  note(`Created ${path}`)
}

async function move(
  from: string,
  to: string,
  { overwrite }: { overwrite?: boolean }
) {
  const source = there(from)
  // The sandbox doesn't have to be said twice.
  const target = there(to.startsWith("sbx_") ? to : `${source.sandboxId}:${to}`)
  if (target.sandboxId !== source.sandboxId)
    throw new CliError(
      "Both have to be in the same sandbox",
      "Between sandboxes, copy it here first with crablet cp."
    )
  const { files } = (await client()).sandbox(source.sandboxId)
  const goal = target.isFolder
    ? path.posix.join(target.path, path.posix.basename(source.path))
    : target.path
  await files.move(source.path, goal, { overwrite })
  note(`Moved to ${goal}`)
}

async function remove(
  targets: string[],
  { recursive }: { recursive?: boolean }
) {
  // All of them are checked before the first is deleted.
  const locations = targets.map(there)
  const crablet = await client()
  for (const { sandboxId, path } of locations) {
    await crablet.sandbox(sandboxId).files.delete(path, { recursive })
    note(`Deleted ${path}`)
  }
}

export function addFileCommands(program: Command) {
  program.commandsGroup("Files and servers:")
  program
    .command("cp")
    .summary("Copy files and folders to or from a sandbox")
    .description(
      "Copy a file or a folder to a sandbox, or from one.\n\nA path in a sandbox is <sandbox>:<path>, and starts at /workspace unless it begins with / or ~. As with cp -r, a source goes into a folder that exists, and folder/. means what is in the folder. - is stdin or stdout."
    )
    .argument("<from>", "what to copy")
    .argument("<to>", "where to")
    .option("--gitignore", "leave out what git ignores, and .git")
    .addHelpText(
      "after",
      `
Examples:
  crablet cp app.py sbx_7f3a:
  crablet cp . sbx_7f3a:/workspace --gitignore
  crablet cp sbx_7f3a:dist ./dist
  crablet cp sbx_7f3a:/tmp/out.json - | jq .`
    )
    .action(cp)

  const file = program
    .command("file")
    .summary("See and change the files in a sandbox")
    .description(
      "See and change the files in a sandbox, anywhere on its disk.\n\nA path in a sandbox is <sandbox>:<path>, and starts at /workspace unless it begins with / or ~. To bring files in or out, use crablet cp."
    )
    .addHelpText(
      "after",
      `
Examples:
  crablet file ls sbx_7f3a:/etc
  crablet file cat sbx_7f3a:app.py
  crablet file mv sbx_7f3a:draft.md docs/final.md
  crablet file rm -r sbx_7f3a:node_modules`
    )
  file
    .command("list")
    .alias("ls")
    .description("List a folder, hidden files too")
    .argument("<path>", "<sandbox>:<path>, or just the sandbox for /workspace")
    .option("--json", "print JSON")
    .action(list)
  file
    .command("cat")
    .description("Print a file")
    .argument("<path>", "<sandbox>:<path>")
    .action(cat)
  file
    .command("mkdir")
    .description("Create a folder, and the ones above it")
    .argument("<path>", "<sandbox>:<path>")
    .action(mkdir)
  file
    .command("move")
    .alias("mv")
    .summary("Move or rename a file or folder")
    .description(
      "Move or rename a file or folder in a sandbox. With a / at the end of the new path, it goes into that folder under its own name."
    )
    .argument("<from>", "<sandbox>:<path>")
    .argument("<to>", "the new path in the same sandbox")
    .option("--overwrite", "replace what is there already")
    .action(move)
  file
    .command("delete")
    .alias("rm")
    .description("Delete files and folders")
    .argument("<path...>", "<sandbox>:<path>")
    .option("-r, --recursive", "folders too, with everything in them")
    .action(remove)
}
