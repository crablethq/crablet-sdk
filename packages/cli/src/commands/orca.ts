// orca: a sandbox for each workspace of Orca, https://orca.dev
//
// `setup` is for people. The others are the steps of an Orca recipe, which our
// Orca plugin has (packages/orca-plugin). Orca describes the workspace in
// variables and on stdin, shows stderr to the person, and reads one JSON object
// from stdout: https://github.com/stablyai/orca, under "Recipe result contract".

import { execFile } from "node:child_process"
import { text } from "node:stream/consumers"
import { promisify } from "node:util"

import type { Command } from "commander"

import { client } from "../client.ts"
import { CliError } from "../errors.ts"
import { finder, liveSandboxes } from "../find.ts"
import { note, print, printJson, showNotes, warn } from "../output.ts"
import type { Env } from "../parse.ts"
import {
  toCreateOptions,
  withSnapshot,
  type SandboxOptions,
} from "../sandbox-options.ts"
import {
  addSourceOptions,
  checkFork,
  startTask,
  SUFFIX,
  type Task,
} from "../start-task.ts"
import { isSshSetUp, setUpSsh, USER } from "./ssh.ts"

/** What packages/orca-plugin is published as. */
const PLUGIN = "https://github.com/crablethq/orca-plugin"

type SourceOptions = SandboxOptions & { fork?: string }

/** In the repository's own Git configuration, which is never committed. */
const SETTING = "crablet.orca"

const git = async (...args: string[]) =>
  (await promisify(execFile)("git", args)).stdout.trim()

/** What `setup` saved for the repository here. */
async function readSource(): Promise<SourceOptions | null> {
  const saved = await git("config", "--get", SETTING).catch(() => "")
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
  if (isGiven) await git("config", "--local", SETTING, JSON.stringify(options))

  const source = isRepository ? await readSource() : null
  const from = source?.fork
    ? `a copy of the sandbox ${source.fork}`
    : source?.snapshot
      ? `the snapshot ${source.snapshot}`
      : "a clone in a new sandbox"
  await print(
    `This computer is ready.${isRepository ? ` New workspaces of this repository start from ${from}.` : ""}

In Orca, once:
  1. Settings > Experimental: turn on Cloud VM
  2. Plugins > Add plugin > From a Git URL: ${PLUGIN}

Then create a workspace, and choose Crablet under Run on > Per-Workspace Environment.`
  )
}

/** What Orca says about a workspace, at every step. */
interface Workspace {
  /** Orca's ID for this machine. */
  instanceId?: string
  workspaceName?: string
  recipeResult?: { userData?: { sandboxId?: string } }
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

/**
 * Orca runs a server of its own in each sandbox. One that was copied would have
 * the same identity as the first, so Orca has to start a new one. Its program,
 * which takes Orca half a minute to upload, can stay.
 */
const FORGET_ORCA = `cd "$HOME"
pkill -KILL -f "$HOME/[.]orca-remote/"
rm -rf .orca .orca-remote/orcad-active.json
find .orca-remote -maxdepth 2 -type f \\( -name ".orcad-*" -o -name "orcad.log" \\) -delete 2>/dev/null
true`

/** For Orca. A workspace is the whole repository, not a worktree of it. */
const toResult = ({ sandbox, folder }: Task, label: string) => ({
  schemaVersion: 2,
  checkoutMode: "provisioned-root",
  connection: {
    type: "ssh",
    projectRoot: folder,
    // The rest is in the configuration that `setup` made.
    target: { label, host: `${sandbox.id}${SUFFIX}`, port: 22, username: USER },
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
    }
  )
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
  // Its address is the same as before.
  await printJson(workspace.recipeResult)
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

With options, run it in a repository that you have in Orca: they say what its new workspaces start from. Without --fork or --snapshot, that is a clone in a new sandbox. They are saved in the repository's own Git configuration, and stay until you run this with others.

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
