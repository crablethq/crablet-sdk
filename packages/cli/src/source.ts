// What new sandboxes for a repository start from. It is saved in the clone on
// this computer, so that the person is asked for it only once.

import { ApiError } from "@crablethq/sdk"

import { canAsk } from "./ask.ts"
import { client } from "./client.ts"
import { CliError } from "./errors.ts"
import { finder } from "./find.ts"
import { plain, warn } from "./output.ts"
import {
  changeSource,
  git,
  prepareSource,
  toGitHubRepo,
} from "./prepare-source.ts"
import type { SandboxOptions } from "./sandbox-options.ts"

export type SourceOptions = SandboxOptions & { fork?: string }

/** In the repository's own Git configuration, which is never committed. */
const SETTING = "crablet.source"
/** What it was called up to 0.10. */
const OLD_SETTING = "crablet.orca"

const readSetting = (name: string) =>
  git("config", "--get", name).catch(() => "")

/** What was saved for the repository here. */
export async function readSource(): Promise<SourceOptions | null> {
  const saved = (await readSetting(SETTING)) || (await readSetting(OLD_SETTING))
  if (!saved) return null
  try {
    return JSON.parse(saved)
  } catch {
    throw new CliError(
      `The setting ${SETTING} in this repository is damaged`,
      "Run crablet orca setup again, with the options you want."
    )
  }
}

export async function saveSource(options: SourceOptions): Promise<void> {
  await git("config", "--local", SETTING, JSON.stringify(options))
  // It usually isn't there.
  await git("config", "--local", "--unset", OLD_SETTING).catch(() => {})
}

/** The repository here, as `you/project`, if it is on GitHub. */
export const gitHubRepo = async () =>
  toGitHubRepo(await git("remote", "get-url", "origin").catch(() => ""))

/** What people call it. `prepare` saves an ID, which stays when the name doesn't. */
export async function nameOf(fork: string): Promise<string> {
  if (!fork.startsWith("sbx_")) return fork
  const sandbox = (await client()).sandbox(fork)
  const { name } = await sandbox.get().catch(() => ({ name: null }))
  return plain(name ?? fork)
}

/** Whether the sandbox that new ones are copies of was deleted. */
async function isGone(fork: string): Promise<boolean> {
  try {
    const sandbox = await finder(await client())(fork)
    return Boolean((await sandbox.get()).stoppedAt)
  } catch (error) {
    if (error instanceof ApiError && error.status === 404) return true
    throw error
  }
}

/** What was saved for the repository here. The first time, it asks the person. */
export async function findSource(): Promise<SourceOptions | null> {
  const saved = await readSource()
  if (!canAsk() || (saved && !(saved.fork && (await isGone(saved.fork)))))
    return saved
  await prepare()
  return readSource()
}

/**
 * Gets a sandbox ready with the person that new ones for this repository are
 * copies of, or changes the one there is.
 */
export async function prepare() {
  const repo = await gitHubRepo()
  // Only there it knows how to get a token.
  if (!repo) return
  const crablet = await client()
  const saved = await readSource()
  // Someone chose what these start from.
  if (saved && !saved.fork) return
  if (saved?.fork) {
    const sandbox = await finder(crablet)(saved.fork).catch(() => null)
    const info = await sandbox?.get().catch(() => null)
    if (sandbox && info && !info.stoppedAt)
      return changeSource(crablet, sandbox, info, repo)
    warn(`The sandbox ${saved.fork} is gone, so this makes a new one.`)
  }
  warn(
    `This makes a sandbox for ${repo} that has everything an agent needs. New ones start as copies of it.`
  )
  await prepareSource(crablet, repo, async (id) => {
    await saveSource({ internet: true, fork: id })
  })
}
