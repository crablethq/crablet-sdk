// task: a sandbox for one task, with the repository on a branch of its own

import type { Command } from "commander"

import { client } from "../client.ts"
import { CliError } from "../errors.ts"
import { liveSandboxes, toHostPart } from "../find.ts"
import { onStopSignal, signalExitCode, type StopSignal } from "../follow.ts"
import { ending, note, print, printJson, warn } from "../output.ts"
import { quote, WORKSPACE_DIR } from "../parse.ts"
import {
  addSandboxOptions,
  SANDBOX_HELP,
  toCreateOptions,
  withSnapshot,
  type SandboxOptions,
} from "../sandbox-options.ts"
import { isSshSetUp, SUFFIX } from "./ssh.ts"

interface TaskOptions extends SandboxOptions {
  repo?: string
  branch?: string
  json?: boolean
}

/**
 * Finds the repository, or clones $REPO, and switches to $BRANCH: the one on
 * the server, or a new one from its default branch. The last line it prints is
 * the folder and what the branch started from, with a tab between.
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
    [ -z "$folder" ] || fail "The snapshot has several repositories. Say which one with --repo"
    folder=\${git%/.git}
  done
  [ -n "$folder" ] || fail "The snapshot has no repository in ${WORKSPACE_DIR} or the home folder. Say which one to clone with --repo"
fi
cd "$folder"

from=
if git remote get-url origin >/dev/null 2>&1; then git fetch --quiet origin; fi
if git show-ref --verify --quiet "refs/remotes/origin/$BRANCH"; then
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

async function task(name: string, options: TaskOptions) {
  // Everything that can be wrong is checked before there is a sandbox.
  const { repo, snapshot, json } = options
  if (!snapshot && !repo)
    throw new CliError(
      "Say what to work on",
      "With --repo you/project, or --snapshot for one that has the repository."
    )
  const host = toHostPart(name)
  if (!host) throw new CliError("The name needs a letter or a digit")
  const branch = options.branch ?? name.trim().replace(/\s+/g, "-")
  if (NOT_A_BRANCH.test(branch))
    throw new CliError(
      `"${branch}" can't be a branch`,
      "Give the branch another name than the task with --branch."
    )
  const create = toCreateOptions({ ...options, name }, process.env)
  // For agents, which refuse some things as root. A snapshot has its own user.
  if (!snapshot && create.image !== "ci") create.user ??= "ubuntu"

  const crablet = await client()
  const [input, live] = await Promise.all([
    withSnapshot(crablet, create),
    liveSandboxes(crablet),
  ])
  const taken = live.find((info) => toHostPart(info.name ?? "") === host)
  if (taken)
    throw new CliError(
      `${host}${SUFFIX} is a sandbox already`,
      `Go on in it, or delete it with: crablet delete ${taken.id}`
    )

  const stop = new AbortController()
  let stopped: StopSignal | undefined
  onStopSignal((signal) => {
    if (stopped) process.exit(signalExitCode(signal))
    stopped = signal
    stop.abort()
  })

  note("Starting a sandbox…")
  // Not aborted, because then nobody would know which sandbox to delete.
  const sandbox = await crablet.sandboxes.create(input)
  try {
    stop.signal.throwIfAborted()
    note(`Getting the branch ${branch}…`)
    const { exitCode, stdout, stderr } = await sandbox.run(CHECK_OUT, {
      env: { REPO: repo ? toRepoUrl(repo) : "", BRANCH: branch },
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
    const [folder = "", from = ""] = stdout
      .trimEnd()
      .split("\n")
      .at(-1)!
      .split("\t")

    const address = `${host}${SUFFIX}`
    if (json)
      return await printJson({
        sandboxId: sandbox.id,
        host: address,
        folder,
        branch,
        /** Null: the branch was there already. */
        startedFrom: from || null,
      })
    warn(
      `${folder} is on ${from ? `the new branch ${branch}, from ${from}` : `the branch ${branch}`}. The sandbox ${ending(sandbox.info)}.

  ssh ${address}
  code --remote ssh-remote+${address} ${quote(folder)}
  T3 Code: Settings > Environments > Add environment > SSH, with the host below

When you are done: crablet delete ${quote(name)}`
    )
    if (!(await isSshSetUp(process.env)))
      warn("Once on this computer, so that the host works: crablet ssh-setup")
    await print(address)
  } catch (error) {
    // So that the same command works the next time.
    await sandbox.delete().catch((failure: Error) => {
      warn(`Couldn't delete ${sandbox.id}: ${failure.message}`)
    })
    if (!stopped) throw error
    process.exitCode = signalExitCode(stopped)
  }
}

export function addTaskCommand(program: Command) {
  const command = program
    .command("task")
    .summary("Start a sandbox for one task, on its own branch")
    .description(
      `Start a sandbox for one task, with your repository on a branch of its own, and print the host to connect your editor or agent app to.

The branch has the task's name. If the repository has it already, you go on with it, and otherwise it starts from the default branch.

Without a snapshot, this clones the repository into a new sandbox. To skip that and the installing, prepare a sandbox once and save it with crablet snapshot create, then start each task from it.

It works as the user ubuntu, who has sudo, because some agents refuse to work without asking as root. A sandbox from a snapshot has the snapshot's user.`
    )
    .argument("<name>", "a name for the task, such as fix-login")
    .option(
      "--repo <repository>",
      "what to clone if the snapshot doesn't have it: you/project on GitHub, or any address that git takes"
    )
    .option("--branch <branch>", "another branch than the task's name")
  addSandboxOptions(command, { named: false })
    .option("--json", "print JSON")
    .addHelpText("after", SANDBOX_HELP)
    .addHelpText(
      "after",
      `
Examples:
  crablet task fix-login --repo you/project
  crablet task fix-login --snapshot project
  crablet task review --snapshot project --branch someone/their-branch
  crablet task fix-login --repo you/private --secret github.com=GITHUB_TOKEN`
    )
    .action(task)
}
