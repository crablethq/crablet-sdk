// Gets the sandbox ready that new ones for a repository are copies of:
// the repository, a way to push, and an agent that the person signed in to.
// What it asks for is asked once, so that a workspace needs nothing.

import { execFile } from "node:child_process"
import { promisify } from "node:util"

import type { Crablet, SandboxInfo, SandboxRef } from "@crablethq/sdk"

import { ask, askHidden, choose } from "./ask.ts"
import { browserCommand, openBrowser } from "./browser-login.ts"
import { setNetwork } from "./client.ts"
import { openShell } from "./commands/shell.ts"
import { liveSandboxes } from "./find.ts"
import { keepProgram } from "./orca-program.ts"
import { note, plain, warn } from "./output.ts"
import { githubSecret } from "./parse.ts"
import { startTask } from "./start-task.ts"

const run = promisify(execFile)

/** A repository on GitHub, as `you/project`, or null. */
export function toGitHubRepo(url: string): string | null {
  const match =
    /^(?:https:\/\/(?:[^@/]+@)?|(?:ssh:\/\/)?git@)github\.com[:/]([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/.exec(
      url
    )
  return match?.[1] ?? null
}

/** Without a login in the sandbox, GitHub takes a token only over HTTPS. */
const toUrl = (repo: string) => `https://github.com/${repo}`

/** Runs git here against GitHub with only this token, or with no sign-in. */
async function gitWith(token: string | null, ...args: string[]) {
  const settings = {
    "credential.helper": "",
    ...(token && {
      "http.https://github.com/.extraHeader": `Authorization: ${githubSecret(token).value}`,
    }),
  }
  const env: Record<string, string | undefined> = {
    ...process.env,
    GIT_TERMINAL_PROMPT: "0",
    // An editor's terminal has one that opens a window.
    GIT_ASKPASS: "true",
    // Not as arguments, which every program here can see.
    GIT_CONFIG_COUNT: String(Object.keys(settings).length),
  }
  Object.entries(settings).forEach(([key, value], i) => {
    env[`GIT_CONFIG_KEY_${i}`] = key
    env[`GIT_CONFIG_VALUE_${i}`] = value
  })
  return run("git", args, { env, timeout: 60_000 }).then(
    () => true,
    () => false
  )
}

/** Asks GitHub like Orca does before it opens a workspace. Pushes nothing. */
const canPush = (repo: string, token: string) =>
  gitWith(
    token,
    ...["push", "--dry-run", "--no-verify", "--quiet", toUrl(repo)],
    "HEAD:refs/heads/crablet-can-push"
  )

/** GitHub's page for a new token, filled in as far as it can be. */
function tokenPage(repo: string): string {
  const [owner = "", name = ""] = repo.split("/")
  return `https://github.com/settings/personal-access-tokens/new?${new URLSearchParams(
    {
      name: `Crablet: ${name}`.slice(0, 40),
      description: `Lets agents in Crablet sandboxes push to ${repo}`,
      target_name: owner,
      contents: "write",
    }
  )}`
}

async function askForToken(repo: string): Promise<string> {
  const page = tokenPage(repo)
  const [, name] = repo.split("/")
  warn(`
Make the token on GitHub:
  1. Repository access: choose Only select repositories, then ${name}.
  2. The permission to write its contents is chosen already.
  3. Pick when it expires. To give Crablet a new one then, run this again.
  4. Generate the token, and copy it.

  ${page}
`)
  const command = browserCommand(process.env)
  if (command) {
    await ask("Press Enter to open that page. ")
    openBrowser(command, page)
  }
  for (;;) {
    const token = await askHidden("Paste the token (it isn't shown): ")
    if (!token) continue
    note("Checking it…")
    if (await canPush(repo, token)) return token
    warn(
      `GitHub doesn't let this token push to ${repo}. Check the repository and the permission, or paste another one. Ctrl-C ends this.`
    )
  }
}

/** The token that agents push with, or null for none. */
async function chooseToken(repo: string): Promise<string | null> {
  const fromGh = await run("gh", ["auth", "token", "--hostname", "github.com"])
    .then(({ stdout }) => stdout.trim())
    .catch(() => "")
  for (;;) {
    const answer = await choose(`How may agents push to ${repo}?`, [
      ["new", "With a token that only reaches this repository (recommended)"],
      ...(fromGh
        ? ([
            [
              "gh",
              "With the token that gh has on this computer. Agents then reach every repository that you can reach with it",
            ],
          ] as ["gh", string][])
        : []),
      ["none", "Not at all"],
    ])
    if (answer === "new") return askForToken(repo)
    note("Checking it…")
    if (answer === "gh") {
      if (await canPush(repo, fromGh)) return fromGh
      warn(`GitHub doesn't let gh's token push to ${repo}.`)
    } else if (await gitWith(null, "ls-remote", "--quiet", toUrl(repo), "HEAD"))
      return null
    else warn(`${repo} is private, so the sandboxes need a token to read it.`)
  }
}

/**
 * Each one opens at the end, because the first time it asks more than who you
 * are, such as whether it may work in this folder. In copies that is answered.
 */
const AGENTS = {
  claude: {
    name: "Claude Code",
    start: "sudo npm install -g @anthropic-ai/claude-code && claude",
  },
  codex: {
    name: "Codex",
    start:
      "sudo npm install -g @openai/codex && codex login --device-auth && codex",
  },
}
type Agent = keyof typeof AGENTS

const chooseAgent = () =>
  choose<Agent | "other">("Which agent do you work with?", [
    ...(Object.keys(AGENTS) as Agent[]).map((id): [Agent, string] => [
      id,
      AGENTS[id].name,
    ]),
    ["other", "Another one, or several"],
  ])

/**
 * Prints the command that installs the packages of the project in $FOLDER, and
 * first their manager if it is missing: Orca doesn't open a workspace without
 * it. It looks for the manager where Orca does.
 */
const INSTALL = `cd "$FOLDER" && [ -f package.json ] || exit 0
set -- $(sed -nE 's/.*"packageManager" *: *"(pnpm|bun|yarn|npm)@([0-9A-Za-z.-]+).*/\\1 \\2/p' package.json | head -n 1)
manager=$1 version=$2
if [ -z "$manager" ]; then
  if [ -f pnpm-lock.yaml ]; then manager=pnpm
  elif [ -f bun.lock ] || [ -f bun.lockb ]; then manager=bun
  elif [ -f yarn.lock ]; then manager=yarn
  else manager=npm
  fi
fi
if ! command -v "$manager" >/dev/null; then
  # npm only has the first Yarn, which refuses projects of the later ones.
  if [ "$manager" = yarn ]; then printf 'sudo npm install -g corepack && sudo corepack enable yarn && '
  else printf 'sudo npm install -g %s && ' "$manager\${version:+@$version}"
  fi
fi
echo "$manager install"`

/** Opens the sandbox's shell, for what only the person can do. */
async function letThemPrepare(
  sandbox: SandboxRef,
  folder: string | null,
  agent?: Agent | "other"
) {
  const known = agent && agent !== "other" ? AGENTS[agent] : null
  const install = folder
    ? (await sandbox.run(INSTALL, { env: { FOLDER: folder } })).stdout.trim()
    : ""
  const typed = [install, known?.start].filter(Boolean).join("; ")
  const installs = [install && "the project's packages", known?.name]
    .filter(Boolean)
    .join(" and ")
  const steps = [
    typed &&
      `Press Enter. The command that installs ${installs} is typed already.`,
    known
      ? `Sign in to ${known.name}, and say that you trust the folder. Then type /exit.`
      : folder && "Install your agents, and sign in to them.",
    "Install what else you need, and start servers if you like. Copies have them running.",
    "Type exit.",
  ].filter(Boolean)
  warn(`
Now you are going into the sandbox. New sandboxes for this repository will be copies of it.

${steps.map((step, i) => `  ${i + 1}. ${step}`).join("\n")}
`)
  const go = folder && `cd '${folder.replaceAll("'", "'\\''")}'`
  await openShell(
    sandbox,
    // One line: a second one would be typed before its prompt is there.
    go ? (typed ? `${go} && ${typed}` : `${go}\r`) : typed
  )
}

/** Puts Orca's program into it from a workspace that is open, if there is one. */
async function addProgram(crablet: Crablet, sandbox: SandboxRef) {
  const open = (await liveSandboxes(crablet)).filter(
    // The names that `create` gives.
    ({ name, status }) =>
      status === "running" && / [0-9a-f]{8}$/.test(name ?? "")
  )
  for (const { id } of open)
    if (await keepProgram(crablet.sandbox(id), sandbox)) return
}

/** Runs git in the current folder. */
export const git = async (...args: string[]) =>
  (await run("git", args)).stdout.trim()

/** Where `startTask` finds the token. */
const VARIABLE = "CRABLET_SETUP_GITHUB_TOKEN"

/** Makes the sandbox, and gives its ID to `save` once it can be copied. */
export async function prepareSource(
  crablet: Crablet,
  repo: string,
  save: (id: string) => Promise<void>
): Promise<void> {
  const token = await chooseToken(repo)
  const agent = await chooseAgent()
  const [branch, name, email] = await Promise.all([
    git("symbolic-ref", "--short", "refs/remotes/origin/HEAD")
      .then((ref) => ref.replace(/^origin\//, ""))
      .catch(() => git("branch", "--show-current")),
    git("config", "user.name").catch(() => ""),
    git("config", "user.email").catch(() => ""),
  ])

  let ready: { sandbox: SandboxRef; folder: string } | undefined
  if (token) process.env[VARIABLE] = token
  try {
    await startTask(
      `${repo.split("/")[1]} for agents`,
      {
        internet: true,
        size: "medium",
        repo: toUrl(repo),
        branch,
        ...(token && { secret: [`github.com=${VARIABLE}`] }),
      },
      async ({ sandbox, folder }, signal) => {
        await sandbox.run(
          `if [ -n "$NAME" ]; then git config --global user.name "$NAME"; fi
if [ -n "$EMAIL" ]; then git config --global user.email "$EMAIL"; fi`,
          { env: { NAME: name, EMAIL: email }, signal }
        )
        await save(sandbox.id)
        ready = { sandbox, folder }
      }
    )
  } finally {
    delete process.env[VARIABLE]
  }
  // Someone stopped it, which deleted the sandbox.
  if (!ready) return
  await finish(crablet, ready.sandbox, () =>
    letThemPrepare(ready!.sandbox, ready!.folder, agent)
  )
}

/** Pauses it after `work`: then it costs nothing, and can still be copied. */
async function finish(
  crablet: Crablet,
  sandbox: SandboxRef,
  work: () => Promise<void>
) {
  // It is only faster with it.
  const adding = addProgram(crablet, sandbox).catch(() => {})
  try {
    await work()
  } finally {
    note("Saving it…")
    await adding
    await sandbox.pause()
  }
}

/** For a repository that has such a sandbox already. */
export async function changeSource(
  crablet: Crablet,
  sandbox: SandboxRef,
  info: SandboxInfo,
  repo: string
): Promise<void> {
  const answer = await choose(
    `New sandboxes for ${repo} are copies of ${plain(info.name ?? info.id)}. What do you want to do?`,
    [
      ["open", "Open it, to change what is in it"],
      ["token", "Give it another token for GitHub"],
      ["nothing", "Leave it as it is"],
    ]
  )
  if (answer === "open")
    await finish(crablet, sandbox, () => letThemPrepare(sandbox, null))
  if (answer !== "token") return
  const token = await chooseToken(repo)
  note("Changing it…")
  const wasPaused = info.status === "paused"
  // Its rules can only change while it is paused.
  if (!wasPaused) await sandbox.pause()
  const { allowedHosts = null, secrets = [] } = info.network ?? {}
  await setNetwork(sandbox.id, {
    allowedHosts,
    secrets: [
      // Without a value, each keeps the one it has.
      ...secrets.filter(({ host }) => host !== "github.com"),
      ...(token ? [githubSecret(token)] : []),
    ],
  })
  if (!wasPaused) await sandbox.resume()
}
