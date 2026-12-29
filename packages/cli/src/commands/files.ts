// cp, file list, cat, mkdir, move, delete

import { createWriteStream } from "node:fs"
import { stat } from "node:fs/promises"
import path from "node:path"

import { ApiError, type FileInfo } from "@crablethq/sdk"
import type { Command } from "commander"

import { client } from "../client.ts"
import { CliError } from "../errors.ts"
import { finder, findSandbox } from "../find.ts"
import {
  bytes,
  fromNow,
  note,
  print,
  printJson,
  table,
  warn,
} from "../output.ts"
import { HOME_DIR, isContents, parseLocation, type Location } from "../parse.ts"
import {
  downloadFile,
  downloadFolder,
  kindOf,
  packFolder,
  uploadChunks,
  uploadFile,
  uploadFolder,
} from "../transfer.ts"

/** The hint for a path that isn't in a sandbox and should be. */
const IN_A_SANDBOX =
  "Write a path in a sandbox like web:app.py or sbx_7f3a:/workspace/app.py"

type Here = Extract<Location, { sandbox: null }>
type There = Exclude<Location, Here>

/** The sandbox, and the path in it. */
async function open(
  { sandbox: id, path: typed, isInHome }: There,
  find = findSandbox
) {
  const sandbox = await find(id)
  const user = isInHome ? (await sandbox.get()).user : "root"
  return {
    sandbox,
    path:
      user === "root"
        ? typed
        : path.posix.join("/home", user, path.posix.relative(HOME_DIR, typed)),
  }
}

async function cp(from: string, to: string, options: { gitignore?: boolean }) {
  const source = parseLocation(from)
  const target = parseLocation(to)
  if (source.sandbox === null && target.sandbox !== null)
    await upload(source.path, target, options)
  else if (source.sandbox !== null && target.sandbox === null)
    await download(source, target.path, options)
  else if (source.sandbox === null)
    throw new CliError("One of the two has to be in a sandbox", IN_A_SANDBOX)
  else
    throw new CliError(
      "One of the two has to be here, not in a sandbox",
      "Write a file here that has a : in its name like ./a:b"
    )
}

async function upload(
  source: string,
  target: There,
  { gitignore }: { gitignore?: boolean }
) {
  const { sandbox, path: at } = await open(target)
  if (source === "-") {
    if (target.isFolder) throw new CliError("Name the file to write stdin to")
    return uploadChunks(sandbox, process.stdin, at)
  }
  const info = await stat(source).catch(() => null)
  if (!info) throw new CliError(`There is no file ${source}`)
  if (gitignore && !info.isDirectory())
    throw new CliError("--gitignore is for copying a folder")
  // Checked before anything is asked of the sandbox.
  const packed = info.isDirectory()
    ? await packFolder(source, { gitignore })
    : null

  const kind = await kindOf(sandbox, at)
  const into = kind === "folder" || (target.isFolder && !packed)
  const goal =
    into && !isContents(source)
      ? path.posix.join(at, path.basename(path.resolve(source)))
      : at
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
  const { sandbox, path: at } = await open(source)
  if (target === "-") return downloadFile(sandbox, at, process.stdout)

  const kind = await kindOf(sandbox, at)
  if (!kind) throw new CliError(`There is no ${at} in the sandbox`)
  const info = await stat(target).catch(() => null)
  if (kind === "folder" && info && !info.isDirectory())
    throw new CliError(`${target} is a file, so a folder can't go at`)
  const into = info?.isDirectory() || (/[/\\]$/.test(target) && kind === "file")
  if (into && !info) throw new CliError(`There is no folder ${target}`)
  const goal =
    into && !source.isContents
      ? path.join(target, path.posix.basename(at))
      : target
  if (kind === "folder") await downloadFolder(sandbox, at, goal)
  else await downloadFile(sandbox, at, createWriteStream(goal))
  note(`Copied to ${goal}`)
}

interface Json {
  json?: boolean
}

/** A path that has to be in a sandbox, for the commands that work there. */
function there(text: string): There {
  const location = parseLocation(text)
  if (location.sandbox === null)
    throw new CliError(`"${text}" doesn't say which sandbox`, IN_A_SANDBOX)
  return location
}

async function list(target: string, { json }: Json) {
  // Without a path, it is what is in /workspace.
  const { sandbox, path } = await open(
    there(target.includes(":") ? target : `${target}:`)
  )
  const { files } = sandbox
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
  const { sandbox, path } = await open(there(target))
  await downloadFile(sandbox, path, process.stdout)
}

async function mkdir(target: string) {
  const { sandbox, path } = await open(there(target))
  await sandbox.files.mkdir(path)
  note(`Created ${path}`)
}

async function move(
  from: string,
  to: string,
  { overwrite }: { overwrite?: boolean }
) {
  const source = there(from)
  // The sandbox doesn't have to be said twice.
  const said = parseLocation(to)
  const target = said.sandbox === null ? there(`${source.sandbox}:${to}`) : said
  const find = finder(await client())
  const { sandbox, path: old } = await open(source, find)
  const { sandbox: other, path: wanted } = await open(target, find)
  if (other.id !== sandbox.id)
    throw new CliError(
      "Both have to be in the same sandbox",
      "Between sandboxes, copy it here first with crablet cp."
    )
  const goal = target.isFolder
    ? path.posix.join(wanted, path.posix.basename(old))
    : wanted
  await sandbox.files.move(old, goal, { overwrite })
  note(`Moved to ${goal}`)
}

async function remove(
  targets: string[],
  { recursive }: { recursive?: boolean }
) {
  // All of them are checked before the first is deleted.
  const locations = targets.map(there)
  const find = finder(await client())
  const sandboxes = await Promise.all(
    locations.map(({ sandbox }) => find(sandbox))
  )
  for (const [i, { path }] of locations.entries()) {
    await sandboxes[i]!.files.delete(path, { recursive })
    note(`Deleted ${path}`)
  }
}

export function addFileCommands(program: Command) {
  program.commandsGroup("Files and servers:")
  program
    .command("cp")
    .summary("Copy files and folders to or from a sandbox")
    .description(
      "Copy a file or a folder to a sandbox, or from one.\n\nA path in a sandbox is <sandbox>:<path>, with its name or ID. It starts at /workspace unless it begins with / or ~. As with cp -r, a source goes into a folder that exists, and folder/. means what is in the folder. - is stdin or stdout."
    )
    .argument("<from>", "what to copy")
    .argument("<to>", "where to")
    .option("--gitignore", "leave out what git ignores, and .git")
    .addHelpText(
      "after",
      `
Examples:
  crablet cp app.py web:
  crablet cp . web:/workspace --gitignore
  crablet cp web:dist ./dist
  crablet cp sbx_7f3a:/tmp/out.json - | jq .`
    )
    .action(cp)

  const file = program
    .command("file")
    .summary("See and change the files in a sandbox")
    .description(
      "See and change the files in a sandbox, anywhere on its disk.\n\nA path in a sandbox is <sandbox>:<path>, with its name or ID. It starts at /workspace unless it begins with / or ~. To bring files in or out, use crablet cp."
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
