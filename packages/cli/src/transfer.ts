// Moves files and folders between here and a sandbox. A folder travels as a
// tar archive, and anything big in pieces, because one upload can hold 100 MB.

import { spawn, type ChildProcess } from "node:child_process"
import { randomUUID } from "node:crypto"
import { once } from "node:events"
import { createReadStream, lstatSync } from "node:fs"
import { mkdir, stat } from "node:fs/promises"
import path from "node:path"
import { Readable } from "node:stream"
import { pipeline } from "node:stream/promises"
import { text } from "node:stream/consumers"
import { createGzip } from "node:zlib"

import { ApiError, type CommandResult, type SandboxRef } from "@crablethq/sdk"

import { CliError } from "./errors.ts"
import { quote } from "./parse.ts"

const PIECE_BYTES = 32 * 1024 * 1024

interface TransferOptions {
  signal?: AbortSignal
}

const temporary = () => `/tmp/.crablet-${randomUUID()}`

/** Runs a command that is part of a transfer, so it has to work. */
async function must(
  sandbox: SandboxRef,
  command: string,
  { signal }: TransferOptions = {}
): Promise<CommandResult> {
  const result = await sandbox.run(command, { signal, cwd: "/" })
  if (result.exitCode !== 0)
    throw new CliError(
      `In the sandbox: ${result.stderr.trim() || `exit code ${result.exitCode}`}`
    )
  return result
}

/** The same bytes in pieces of `size`; only the last can be smaller. */
async function* inPieces(
  source: AsyncIterable<Uint8Array>,
  size: number
): AsyncGenerator<Uint8Array> {
  let chunks: Uint8Array[] = []
  let length = 0
  for await (let chunk of source) {
    while (length + chunk.length >= size) {
      chunks.push(chunk.subarray(0, size - length))
      yield Buffer.concat(chunks)
      chunk = chunk.subarray(size - length)
      chunks = []
      length = 0
    }
    chunks.push(chunk)
    length += chunk.length
  }
  if (length) yield Buffer.concat(chunks)
}

/** Writes a file of any size in the sandbox. Its folder is created. */
export async function uploadChunks(
  sandbox: SandboxRef,
  source: AsyncIterable<Uint8Array>,
  target: string,
  { signal }: TransferOptions = {}
): Promise<void> {
  const pieces = inPieces(source, PIECE_BYTES)
  const first = (await pieces.next()).value ?? new Uint8Array()
  if (first.length < PIECE_BYTES) {
    await sandbox.files.write(target, first, { signal })
    return
  }
  const folder = temporary()
  try {
    let count = 0
    const add = (piece: Uint8Array) =>
      // Same length, so the shell puts them in order.
      sandbox.files.write(
        `${folder}/${String(count++).padStart(6, "0")}`,
        piece,
        { signal }
      )
    await add(first)
    for await (const piece of pieces) await add(piece)
    await must(
      sandbox,
      `mkdir -p ${quote(path.posix.dirname(target))} && cat ${folder}/* >${quote(target)}`,
      { signal }
    )
  } finally {
    await sandbox.run(`rm -rf ${folder}`).catch(() => {})
  }
}

export interface PackedFolder {
  folder: string
  /** Only these paths in it, each ending in a null character. */
  files?: string
}

/** Checks the folder, and finds what to send. */
export async function packFolder(
  folder: string,
  { gitignore = false }: { gitignore?: boolean } = {}
): Promise<PackedFolder> {
  const info = await stat(folder).catch(() => null)
  if (!info) throw new CliError(`There is no folder ${folder}`)
  if (!info.isDirectory()) throw new CliError(`${folder} isn't a folder`)
  if (!gitignore) return { folder }

  const git = run("git", [
    ...["-C", folder, "ls-files", "-z"],
    ...["--cached", "--others", "--exclude-standard"],
  ])
  const [listed] = await Promise.all([text(git.child.stdout!), git.done])
  const files = [...new Set(listed.split("\0"))].filter(
    // Git also lists files that were deleted but not committed yet.
    (file) =>
      file && lstatSync(path.join(folder, file), { throwIfNoEntry: false })
  )
  return { folder, files: files.map((file) => `${file}\0`).join("") }
}

/** Starts a program here. `done` rejects with what it said if it fails. */
function run(program: string, args: string[]) {
  const child: ChildProcess = spawn(program, args, {
    stdio: ["pipe", "pipe", "pipe"],
    // Without it, macOS packs its own metadata as extra files.
    env: { ...process.env, COPYFILE_DISABLE: "1" },
  })
  // It can end before it read everything; its exit code says why.
  child.stdin!.on("error", () => {})
  const stderr = text(child.stderr!)
  const done = (async () => {
    let code: number | null
    try {
      ;[code] = await once(child, "close")
    } catch (error) {
      const { code } = error as NodeJS.ErrnoException
      throw new CliError(
        code === "ENOENT"
          ? `This needs ${program}, which isn't installed here`
          : `Couldn't start ${program}: ${(error as Error).message}`
      )
    }
    if (code !== 0) throw new CliError(`${program}: ${(await stderr).trim()}`)
  })()
  // Whoever waits for it still gets the error.
  done.catch(() => {})
  return { child, done }
}

/** Puts what is in the folder into `target`, next to what is there. */
export async function uploadFolder(
  sandbox: SandboxRef,
  { folder, files }: PackedFolder,
  target: string,
  signal?: AbortSignal
): Promise<void> {
  const tar = run("tar", [
    ...["--no-xattrs", "-cf", "-", "-C", folder],
    ...(files === undefined ? ["."] : ["--null", "-T", "-"]),
  ])
  tar.child.stdin!.end(files)
  const archive = temporary()
  try {
    // Not by tar: macOS's puts zeros behind it, which some gzips refuse.
    const packed = tar.child.stdout!.pipe(createGzip())
    await uploadChunks(sandbox, packed, archive, { signal })
    await tar.done
    await must(
      sandbox,
      // Folders that exist keep their mode: /tmp has to stay open to everyone.
      `mkdir -p ${quote(target)} && tar -xzf ${archive} --no-same-owner --no-overwrite-dir -C ${quote(target)}`,
      { signal }
    )
  } finally {
    tar.child.kill()
    if (!signal?.aborted) await sandbox.run(`rm -f ${archive}`).catch(() => {})
  }
}

/** What a path in the sandbox is, following links. */
export async function kindOf(
  sandbox: SandboxRef,
  target: string
): Promise<"folder" | "file" | null> {
  try {
    const { type } = await sandbox.files.info(target)
    return type === "directory" ? "folder" : "file"
  } catch (error) {
    if (error instanceof ApiError && error.code === "not_found") {
      // It says the same of a sandbox that isn't there.
      await sandbox.get()
      return null
    }
    throw error
  }
}

export async function uploadFile(
  sandbox: SandboxRef,
  source: string,
  target: string
): Promise<void> {
  const { mode } = await stat(source)
  await uploadChunks(sandbox, createReadStream(source), target)
  if (mode & 0o111) await must(sandbox, `chmod +x ${quote(target)}`)
}

export async function downloadFile(
  sandbox: SandboxRef,
  source: string,
  target: NodeJS.WritableStream
): Promise<void> {
  const { stream, size } = await sandbox.files.readStream(source)
  let received = 0
  await pipeline(
    Readable.fromWeb(stream as import("node:stream/web").ReadableStream),
    async function* (chunks: AsyncIterable<Uint8Array>) {
      for await (const chunk of chunks) {
        received += chunk.length
        yield chunk
      }
    },
    target,
    // stdout stays open for what comes next.
    { end: target !== process.stdout }
  )
  if (received !== size)
    throw new CliError(`The download was cut off after ${received} bytes`)
}

/** Puts what is in the sandbox's folder into `target`, next to what is there. */
export async function downloadFolder(
  sandbox: SandboxRef,
  source: string,
  target: string
): Promise<void> {
  const archive = temporary()
  try {
    await must(
      sandbox,
      // Without the folder itself, whose mode the one here would get.
      `cd ${quote(source)} && find . -mindepth 1 -maxdepth 1 -print0 | tar -czf ${archive} --null -T -`
    )
    await mkdir(target, { recursive: true })
    const tar = run("tar", ["-xzf", "-", "--no-same-owner", "-C", target])
    try {
      await downloadFile(sandbox, archive, tar.child.stdin!)
    } catch (error) {
      // When tar failed first, its reason is the better one.
      if (tar.child.exitCode !== null) await tar.done
      tar.child.kill()
      throw error
    }
    await tar.done
  } finally {
    await sandbox.run(`rm -f ${archive}`).catch(() => {})
  }
}
