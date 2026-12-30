// What `crablet task` and the commands for one app share: a sandbox for one task,
// with the repository on a branch of its own.

import type { Crablet, Sandbox } from "@crablethq/sdk"
import type { Command } from "commander"

import { client } from "./client.ts"
import { CliError } from "./errors.ts"
import { finder, liveSandboxes, SANDBOX, toHostPart } from "./find.ts"
import { onStopSignal, signalExitCode, type StopSignal } from "./follow.ts"
import { note, warn } from "./output.ts"
import { WORKSPACE_DIR } from "./parse.ts"
import {
  addSandboxOptions,
  SANDBOX_HELP,
  toCreateOptions,
  toTimeouts,
  withSnapshot,
  type SandboxOptions,
} from "./sandbox-options.ts"

/** What the names of SSH hosts end with, so that SSH knows which are sandboxes. */
export const SUFFIX = ".crablet"

/**
 * What they end with for an app that stays connected all day. Its connection
 * doesn't keep the sandbox from pausing while nobody uses it.
 */
export const APP_SUFFIX = `.app${SUFFIX}`

export interface TaskOptions extends SandboxOptions {
  repo?: string
  branch?: string
  fork?: string
  /** Where the branch starts, instead of where the repository has it. */
  startAt?: { ref: string; commit: string }
}

export interface Task {
  sandbox: Sandbox
  /** For SSH, such as `fix-login.crablet`. */
  host: string
  folder: string
  branch: string
  /** Null: the branch was there already. */
  startedFrom: string | null
}

/**
 * Finds the repository, or clones $REPO, and switches to $BRANCH: the one on
 * the server, or a new one from its default branch. With $COMMIT, the branch is
 * at exactly that commit, which $REF has if the repository doesn't have it yet.
 * The last line it prints is the folder and what the branch started from, with
 * a tab between.
 */
const CHECK_OUT = `set -eu
umask 022
export GIT_TERMINAL_PROMPT=0
export GIT_SSH_COMMAND="ssh -o BatchMode=yes -o StrictHostKeyChecking=accept-new"
fail() { echo "$1" >&2; exit 1; }

folder=
if [ -n "$REPO" ]; then
  name=\${REPO%/}; name=\${name##*[/:]}; name=\${name%.git}
  for parent in ${WORKSPACE_DIR} "$HOME"; do
    if [ -z "$folder" ] && [ -e "$parent/$name/.git" ]; then folder=$parent/$name; fi
  done
  if [ -z "$folder" ]; then
    folder=${WORKSPACE_DIR}/$name
    git clone --quiet "$REPO" "$folder"
  fi
else
  for git in ${WORKSPACE_DIR}/.git ${WORKSPACE_DIR}/*/.git "$HOME"/*/.git; do
    [ -e "$git" ] || continue
    [ -z "$folder" ] || fail "It has several repositories. Say which one with --repo"
    folder=\${git%/.git}
  done
  [ -n "$folder" ] || fail "It has no repository in ${WORKSPACE_DIR} or the home folder. Say which one to clone with --repo"
fi
cd "$folder"

from=
if git remote get-url origin >/dev/null 2>&1; then git fetch --quiet origin; fi
if [ -n "$COMMIT" ]; then
  from=$COMMIT
  has() { git cat-file -e "$COMMIT^{commit}" 2>/dev/null; }
  has || git fetch --quiet "$REPO" "$REF"
  has || fail "$REF doesn't have the commit $COMMIT"
  git switch --quiet --no-track -C "$BRANCH" "$COMMIT"
elif git show-ref --verify --quiet "refs/remotes/origin/$BRANCH"; then
  if git show-ref --verify --quiet "refs/heads/$BRANCH"; then
    git switch --quiet "$BRANCH"
    git merge --quiet --ff-only "origin/$BRANCH"
  else
    git switch --quiet --track -c "$BRANCH" "origin/$BRANCH"
  fi
elif git show-ref --verify --quiet "refs/heads/$BRANCH"; then
  git switch --quiet "$BRANCH"
else
  from=$(git symbolic-ref --quiet --short refs/remotes/origin/HEAD || git rev-parse --abbrev-ref HEAD)
  git switch --quiet --no-track -c "$BRANCH" "$from"
fi
printf '%s\\t%s\\n' "$folder" "$from"`

/** `you/project` is on GitHub. */
const toRepoUrl = (repo: string) =>
  /^[\w.-]+\/[\w.-]+$/.test(repo) ? `https://github.com/${repo}` : repo

/** What git doesn't allow in a branch's name. */
const NOT_A_BRANCH = /[\s~^:?*[\\\p{Cc}]|\.\.|@\{|\/\/|^[-/.]|[/.]$|\.lock$/u

/** The options that a copy has from the sandbox it is copied from. */
const COPIED = ["image", "size", "user", "allowHost", "secret"] as const

export function checkFork(options: TaskOptions) {
  if (options.snapshot)
    throw new CliError("--fork and --snapshot don't go together")
  if (!options.internet || COPIED.some((name) => options[name] !== undefined))
    throw new CliError(
      "--fork takes no options for the machine or its network",
      "The copy has the size, the user, the network rules and the secrets of the sandbox."
    )
}

/**
 * Checks everything that can be wrong before there is a sandbox. The function
 * it returns starts one.
 */
async function prepare(
  crablet: Crablet,
  name: string,
  options: TaskOptions
): Promise<() => Promise<Sandbox>> {
  const { fork } = options
  if (fork) {
    checkFork(options)
    const timeouts = toTimeouts(options)
    const source = await finder(crablet)(fork)
    return async () => {
      note(`Copying ${fork.startsWith("sbx_") ? "the sandbox" : fork}…`)
      const [copy] = await source.fork({ name, ...timeouts })
      if (copy.info.kept === "files")
        warn("Only the files were copied. Start the servers again.")
      return copy
    }
  }
  const create = toCreateOptions({ ...options, name }, process.env)
  // For agents, which refuse some things as root. A snapshot has its own user.
  if (!options.snapshot && create.image !== "ci") create.user ??= "ubuntu"
  const input = await withSnapshot(crablet, create)
  return () => {
    note("Starting a sandbox…")
    return crablet.sandboxes.create(input)
  }
}

/**
 * Starts a sandbox for the task, gets the repository on its branch, and calls
 * `onReady`. If anything of that fails, or someone stops it, it deletes the
 * sandbox, so that the same command works the next time. Prints nothing to
 * stdout.
 */
export async function startTask(
  name: string,
  options: TaskOptions,
  onReady: (task: Task, signal: AbortSignal) => Promise<void>
): Promise<void> {
  const { repo, snapshot, fork, startAt } = options
  if (!snapshot && !fork && !repo)
    throw new CliError(
      "Say what to work on",
      "With --repo you/project, or --fork or --snapshot for something that has the repository."
    )
  const hostPart = toHostPart(name)
  if (!hostPart) throw new CliError("The name needs a letter or a digit")
  const host = `${hostPart}${SUFFIX}`
  const branch = options.branch ?? name.trim().replace(/\s+/g, "-")
  if (NOT_A_BRANCH.test(branch))
    throw new CliError(
      `"${branch}" can't be a branch`,
      "Give the branch another name than the task with --branch."
    )
  if (fork) checkFork(options)
  else toCreateOptions(options, process.env)

  const crablet = await client()
  const [start, live] = await Promise.all([
    prepare(crablet, name, options),
    liveSandboxes(crablet),
  ])
  const taken = live.find((info) => toHostPart(info.name ?? "") === hostPart)
  if (taken)
    throw new CliError(
      `${host} is a sandbox already`,
      `Go on in it, or delete it with: crablet delete ${taken.id}`
    )

  const stop = new AbortController()
  let stopped: StopSignal | undefined
  onStopSignal((signal) => {
    if (stopped) process.exit(signalExitCode(signal))
    stopped = signal
    stop.abort()
  })

  // Not aborted, because then nobody would know which sandbox to delete.
  const sandbox = await start()
  try {
    stop.signal.throwIfAborted()
    note(`Getting the branch ${branch}…`)
    const { exitCode, stdout, stderr } = await sandbox.run(CHECK_OUT, {
      env: {
        REPO: repo ? toRepoUrl(repo) : "",
        BRANCH: branch,
        REF: startAt?.ref ?? "",
        COMMIT: startAt?.commit ?? "",
      },
      signal: stop.signal,
    })
    if (exitCode !== 0)
      throw new CliError(
        `Couldn't get the branch ${branch}:\n${stderr.trim()}`,
        /could not read Username|Authentication failed|Permission denied/.test(
          stderr
        )
          ? "For a private repository on GitHub, add --secret github.com=GITHUB_TOKEN, with a token in that variable."
          : undefined
      )
    const [folder = "", startedFrom = ""] = stdout
      .trimEnd()
      .split("\n")
      .at(-1)!
      .split("\t")
    await onReady(
      { sandbox, host, folder, branch, startedFrom: startedFrom || null },
      stop.signal
    )
    stop.signal.throwIfAborted()
  } catch (error) {
    await sandbox.delete().catch((failure: Error) => {
      warn(`Couldn't delete ${sandbox.id}: ${failure.message}`)
    })
    if (!stopped) throw error
    process.exitCode = signalExitCode(stopped)
  }
}

/** What a task's sandbox starts from, and what it is like. */
export function addSourceOptions(command: Command): Command {
  command.option(
    "--fork <sandbox>",
    `start from a copy of this sandbox, with what runs in it: ${SANDBOX}`
  )
  return addSandboxOptions(command, { named: false }).addHelpText(
    "after",
    SANDBOX_HELP
  )
}

/** What describes a task, for `startTask`. */
export function addTaskOptions(command: Command): Command {
  command
    .option(
      "--repo <repository>",
      "what to clone if it isn't there already: you/project on GitHub, or any address that git takes"
    )
    .option("--branch <branch>", "another branch than the task's name")
  return addSourceOptions(command)
}
