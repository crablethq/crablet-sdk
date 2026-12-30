// orca: a sandbox for each workspace of Orca, https://orca.dev
//
// `setup` is for people. The others are the steps of an Orca recipe, which our
// Orca plugin has (packages/orca-plugin). Orca describes the workspace in
// variables and on stdin, shows stderr to the person, and reads one JSON object
// from stdout: https://github.com/stablyai/orca, under "Recipe result contract".

import { spawn } from "node:child_process"
import { text } from "node:stream/consumers"

import type { Command } from "commander"

import { canAsk } from "../ask.ts"
import { client } from "../client.ts"
import { CliError } from "../errors.ts"
import { finder, liveSandboxes } from "../find.ts"
import { FORGET_ORCA, keepProgram } from "../orca-program.ts"
import { note, print, printJson, showNotes, warn } from "../output.ts"
import type { Env } from "../parse.ts"
import { git } from "../prepare-source.ts"
import { toCreateOptions, withSnapshot } from "../sandbox-options.ts"
import {
  nameOf,
  prepare,
  readSource,
  saveSource,
  type SourceOptions,
} from "../source.ts"
import {
  addSourceOptions,
  APP_SUFFIX,
  checkFork,
  startTask,
  type Task,
} from "../start-task.ts"
import { isSshSetUp, setUpSsh, thisCrablet, USER } from "./ssh.ts"

async function setup(options: SourceOptions) {
  // --internet is there without being typed.
  const isGiven = Object.keys(options).length > 1 || !options.internet
  const isRepository = await git("rev-parse", "--git-dir").then(
    () => true,
    () => false
  )
  if (isGiven) {
    if (!isRepository)
      throw new CliError(
        "These options are for one repository",
        "Run this in the folder of the repository that you have in Orca."
      )
    const crablet = await client()
    if (options.fork) {
      checkFork(options)
      await finder(crablet)(options.fork)
    } else await withSnapshot(crablet, toCreateOptions(options, process.env))
  }
  await setUpSsh()
  if (isGiven) await saveSource(options)
  else if (isRepository && canAsk()) await prepare()

  const source = isRepository ? await readSource() : null
  const from = source?.fork
    ? `a copy of the sandbox ${await nameOf(source.fork)}`
    : source?.snapshot
      ? `the snapshot ${source.snapshot}`
      : "a clone in a new sandbox"
  await print(
    `This computer is ready.${isRepository ? ` New workspaces of this repository start from ${from}.` : ""}

In Orca, once:
  1. Settings > Experimental: turn on Cloud VM
  2. Plugins: search for Crablet, and install it

Then create a workspace: open the menu with this computer's name, and choose Crablet under Per-Workspace Environment.

Orca opens the first agent of a workspace in a terminal. To chat with it instead, right-click there and choose Continue in Chat.`
  )
}

/** What Orca says about a workspace, at every step. */
interface Workspace {
  /** Orca's ID for this machine. */
  instanceId?: string
  workspaceName?: string
  recipeResult?: RecipeResult
}

/** What toResult() made, at least once. */
interface RecipeResult {
  connection?: { target?: object }
  userData?: { sandboxId?: string }
}

/**
 * The sandbox's name. It says which machine of Orca's it is, so that `destroy`
 * finds it even if Orca was closed before it got to know the sandbox's ID.
 */
function toName({ instanceId, workspaceName }: Workspace): string {
  if (!instanceId)
    throw new CliError(
      "This command is for Orca",
      "To set it up on this computer: crablet orca setup"
    )
  return `${(workspaceName || "workspace").slice(0, 80).trim()} ${instanceId.slice(-8)}`
}

/** Without a login in the sandbox, GitHub takes a token only over HTTPS. */
const toHttps = (url: string) =>
  url.replace(/^(?:ssh:\/\/)?git@github\.com[:/]/, "https://github.com/")

/** Orca stays connected as long as it's open. */
const toHost = (sandboxId: string) => `${sandboxId}${APP_SUFFIX}`

/** For Orca. A workspace is the whole repository, not a worktree of it. */
const toResult = ({ sandbox, folder }: Task, label: string) => ({
  schemaVersion: 2,
  checkoutMode: "provisioned-root",
  connection: {
    type: "ssh",
    projectRoot: folder,
    // The rest is in the configuration that `setup` made.
    target: { label, host: toHost(sandbox.id), port: 22, username: USER },
  },
  userData: { sandboxId: sandbox.id },
})

async function create() {
  showNotes()
  const { env } = process
  const name = toName(fromEnv(env))
  const {
    ORCA_REPO_URL: url,
    ORCA_REPO_BRANCH: branch,
    ORCA_REPO_REF: ref,
    ORCA_REPO_REF_HEAD: commit,
  } = env
  if (!url || !branch || !ref || !commit)
    throw new CliError(
      "Orca didn't say which commit to start from",
      "The repository needs a remote on GitHub. If it has one, update Orca and its Crablet plugin."
    )
  if (!(await isSshSetUp(env)))
    throw new CliError(
      "Orca can't connect to sandboxes yet",
      "Once on this computer, run: crablet orca setup"
    )
  const source = (await readSource()) ?? { internet: true }
  await startTask(
    name,
    { ...source, repo: toHttps(url), branch, startAt: { ref, commit } },
    async (task, signal) => {
      if (source.fork || source.snapshot)
        await task.sandbox.run(FORGET_ORCA, { signal })
      note(`${task.folder} is on ${branch}. Connecting Orca…`)
      await printJson(toResult(task, name))
      if (source.fork) keepLater(task.sandbox.id, source.fork)
    }
  )
}

/**
 * Goes on after Orca has its answer, and says nothing: if it fails, the next
 * workspace is only slower, and tries again.
 */
function keepLater(id: string, source: string) {
  const [program, ...args] = thisCrablet()
  spawn(program!, [...args, "orca", "keep", id, source], {
    detached: true,
    stdio: "ignore",
  })
    .on("error", () => {})
    .unref()
}

async function keep(id: string, source: string) {
  const crablet = await client()
  await keepProgram(crablet.sandbox(id), await finder(crablet)(source), {
    seconds: 600,
  })
}

const fromEnv = (env: Env): Workspace => ({
  instanceId: env.ORCA_VM_INSTANCE_ID,
  workspaceName: env.ORCA_WORKSPACE_NAME,
})

async function readWorkspace(): Promise<Workspace> {
  showNotes()
  const input = process.stdin.isTTY ? "" : await text(process.stdin)
  try {
    return JSON.parse(input)
  } catch {
    // Says what the command is for.
    return {}
  }
}

/** The workspace's sandbox, which Orca knows once `create` was done. */
async function sandboxOf(workspace: Workspace) {
  toName(workspace)
  const id = workspace.recipeResult?.userData?.sandboxId
  if (!id) throw new CliError("Orca didn't say which sandbox it is")
  return (await client()).sandbox(id)
}

async function suspend() {
  const sandbox = await sandboxOf(await readWorkspace())
  note("Pausing the sandbox…")
  const { kept } = await sandbox.pause()
  if (kept === "files") warn("Only its files were kept. What ran in it ended.")
}

async function resume() {
  const workspace = await readWorkspace()
  const sandbox = await sandboxOf(workspace)
  note("Resuming the sandbox…")
  await sandbox.resume()
  // Workspaces from before APP_SUFFIX get their new address this way.
  const { connection, ...result } = workspace.recipeResult!
  const target = { ...connection?.target, host: toHost(sandbox.id) }
  await printJson({ ...result, connection: { ...connection, target } })
}

async function destroy() {
  const workspace = await readWorkspace()
  const name = toName(workspace)
  const crablet = await client()
  const id =
    workspace.recipeResult?.userData?.sandboxId ??
    (await liveSandboxes(crablet)).find((info) => info.name === name)?.id
  // `create` deletes it itself when something goes wrong.
  if (!id) return note("The sandbox is gone already.")
  note("Deleting the sandbox…")
  await crablet.sandbox(id).delete()
}

export function addOrcaCommands(program: Command) {
  const orca = program
    .command("orca")
    .summary("Give each workspace in Orca its own sandbox")
    .description(
      "Give each workspace in Orca (https://orca.dev) its own sandbox."
    )
  addSourceOptions(
    orca
      .command("setup")
      .summary("Get this computer and a repository ready for Orca")
      .description(
        `Let Orca on this computer start a sandbox for each workspace and connect to it. Do it once.

In a repository on GitHub, it also gets a sandbox ready with you that new workspaces are copies of. Run it there again to change that sandbox. With options, it asks nothing: they say what new workspaces start from instead. All of it is saved in the repository's own Git configuration.

A copy made with --fork has the secrets of the sandbox, such as the one for GitHub. Of a --secret given here, only the variable's name is saved: Orca needs the variable each time, and has none of your shell's when you open it as an app.`
      )
  )
    .addHelpText(
      "after",
      `
Examples:
  crablet orca setup
  crablet orca setup --fork project
  crablet orca setup --snapshot project --secret github.com=GITHUB_TOKEN`
    )
    .action(setup)
  orca
    .command("keep <workspace> <source>", { hidden: true })
    .description("Keep Orca's program for the next workspace")
    .action(keep)
  for (const [name, step] of Object.entries({
    create,
    suspend,
    resume,
    destroy,
  }))
    orca
      .command(name, { hidden: true })
      .description("What Orca's recipe runs")
      .action(step)
}
