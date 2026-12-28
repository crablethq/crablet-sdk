// cp

import { createWriteStream } from "node:fs"
import { stat } from "node:fs/promises"
import path from "node:path"

import type { Command } from "commander"

import { client } from "../client.ts"
import { CliError } from "../errors.ts"
import { note } from "../output.ts"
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
}
