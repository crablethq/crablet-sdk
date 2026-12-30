// t3: a task's sandbox, opened in T3 Code

import { spawn } from "node:child_process"
import { once } from "node:events"

import type { SandboxRef } from "@crablethq/sdk"
import type { Command } from "commander"

import { browserCommand, openBrowser } from "../browser-login.ts"
import { client } from "../client.ts"
import { CliError } from "../errors.ts"
import { finder, liveSandboxes, toHostPart } from "../find.ts"
import { note, plain, print, warn } from "../output.ts"
import { quote, WORKSPACE_DIR } from "../parse.ts"
import { findSource, gitHubRepo } from "../source.ts"
import { addTaskOptions, startTask, type TaskOptions } from "../start-task.ts"

/** T3 Code's own default. */
const PORT = 3773

// T3 Code's server prints a pairing link when it starts, which works like a
// password. So its output goes to a file that only its user can read, instead of
// becoming the output of a command, which the whole workspace can.
const SHARED = `set -euo pipefail
home=$HOME/.t3; data=$home/userdata; log=$home/crablet.log; ended=$home/crablet.ended
export PATH="$PATH:$HOME/.local/bin"
answers() { curl -fs --max-time 5 -o /dev/null http://localhost:${PORT}/.well-known/t3/environment; }`

/**
 * Installs T3 Code if it isn't there. In a new sandbox it also gets another
 * identity than where its files are from: the app takes two servers with one ID
 * for the same, and the devices that were paired there aren't here. Prints
 * `running` if there is nothing to start.
 *
 * $home/crablet-sandbox has the sandbox that this was done for, and the project.
 */
const PREPARE = `${SHARED}
if ! command -v t3 >/dev/null; then
  curl -fsSL https://t3.codes/install.sh | sh >&2
fi
mkdir -p "$data"
was=; folder=
if [ -e "$home/crablet-sandbox" ]; then { read -r was; read -r folder; } <"$home/crablet-sandbox"; fi
if [ -n "$NEW" ] || { [ -n "$was" ] && [ "$was" != "$SANDBOX" ]; }; then
  pid=$(sed -n 's/.*"pid":\\([0-9]*\\).*/\\1/p' "$data/server-runtime.json" 2>/dev/null || true)
  runs() { [ -n "$pid" ] && [ "$(cat "/proc/$pid/comm" 2>/dev/null)" = t3 ]; }
  if runs; then
    kill "$pid"
    for _ in $(seq 50); do runs || break; sleep 0.2; done
    if runs; then kill -9 "$pid"; sleep 0.2; fi
  fi
  rm -f "$data/environment-id" "$data/secrets/server-signing-key.bin" "$data"/secrets/cloud-link-*
  t3 environment name "$NAME" >/dev/null
  printf '%s\\n' "$SANDBOX" "\${FOLDER:-$folder}" >"$home/crablet-sandbox"
fi
if answers; then echo running; else rm -f "$log" "$ended"; fi`

const SERVE = `${SHARED}
folder=$(sed -n 2p "$home/crablet-sandbox" 2>/dev/null || true)
(umask 077 && : >"$log")
code=0
t3 serve --host 0.0.0.0 --port ${PORT} "\${folder:-${WORKSPACE_DIR}}" >"$log" 2>&1 || code=$?
echo "$code" >"$ended"
exit "$code"`

/** Waits for the server. The last line it prints is a new pairing code, as JSON. */
const PAIR = `${SHARED}
for _ in $(seq 300); do
  if answers; then up=1; break; fi
  if [ -e "$ended" ]; then break; fi
  sleep 0.2
done
if [ -z "\${up:-}" ]; then
  echo "T3 Code didn't start:" >&2
  grep -v 'token=' "$log" | tail -n 20 >&2
  exit 1
fi
folder=$(sed -n 2p "$home/crablet-sandbox" 2>/dev/null || true)
if [ -n "$folder" ]; then
  added=$(t3 project add "$folder" 2>&1) || case $added in
    *ProjectAlreadyExists*) ;;
    *) echo "$added" >&2; exit 1 ;;
  esac
fi
t3 auth pairing create --ttl 5m --json | tr -d '\\n'`

/** As a login shell, so that T3 Code finds the agents that are installed. */
const inLogin = (script: string) => `exec bash -lc ${quote(script)}`

interface Server {
  /** Opens T3 Code's own page. Whoever has it still needs to be paired. */
  url: string
  /** Pairs one device, within 5 minutes. As good as a password. */
  pairingUrl: string
  /** What T3 Code calls the sandbox. */
  name: string
}

/** Gets T3 Code running in the sandbox, which resumes if it is paused. */
async function serve(
  sandbox: SandboxRef,
  /** What the app shows for it. */
  name: string,
  /** The project, in a new sandbox. */
  folder: string | null = null,
  signal?: AbortSignal
): Promise<Server> {
  const run = async (script: string, env?: Record<string, string>) => {
    const result = await sandbox.run(inLogin(script), { env, signal })
    if (result.exitCode !== 0)
      throw new CliError(
        result.stderr.trim() || "Couldn't get T3 Code running in the sandbox"
      )
    return result.stdout.trim()
  }
  note("Starting T3 Code in it…")
  // T3 Code takes no longer ones.
  const label = name.slice(0, 64)
  const state = await run(PREPARE, {
    SANDBOX: sandbox.id,
    NEW: folder ? "1" : "",
    NAME: label,
    FOLDER: folder ?? "",
  })
  if (!state.endsWith("running")) await sandbox.start(inLogin(SERVE))
  const [{ url }, code] = await Promise.all([
    // T3 Code can't sign in to Crablet, and has a login of its own. Its app
    // signs the URL that it asks, and its server checks that it has that URL.
    // It stays connected as long as it's open.
    sandbox.previews.open(PORT, {
      access: "link",
      host: "public",
      background: true,
      signal,
    }),
    run(PAIR),
  ])
  const { credential } = JSON.parse(code.slice(code.indexOf("{"))) as {
    credential: string
  }
  const base = url.replace(/\/$/, "")
  return {
    url: base,
    pairingUrl: `${base}/pair#token=${credential}`,
    name: label,
  }
}

/** What T3 Code's app opens to pair itself. */
export const toAppLink = (pairingUrl: string) =>
  `t3code://pair?${new URLSearchParams({ pairingUrl })}`

/** Whether a program on this computer took the link. */
async function openApp(
  [program, ...args]: string[],
  link: string
): Promise<boolean> {
  const child = spawn(program!, [...args, link], {
    stdio: "ignore",
    timeout: 10_000,
  })
  try {
    const [code] = await once(child, "close")
    return code === 0
  } catch {
    return false
  }
}

interface Options extends TaskOptions {
  web?: boolean
  link?: boolean
}

async function show({ url, pairingUrl, name }: Server, { web, link }: Options) {
  const opener = link ? null : browserCommand(process.env)
  if (!opener) {
    warn(
      "Open this link in a browser, or add it in T3 Code under Settings > Environments. It works once, within 5 minutes. Treat it like a password."
    )
    return print(pairingUrl)
  }
  if (!web && (await openApp(opener, toAppLink(pairingUrl))))
    // Its link can only add the sandbox, not open the project in it.
    warn(
      `Opened it in T3 Code. Add the backend there, then choose your project under ${plain(name)} in the sidebar.`
    )
  else {
    openBrowser(opener, pairingUrl)
    warn("Opened it in your browser.")
  }
  await print(url)
}

const afterwards = (name: string) => `
It pauses when no agent works and nobody uses it, also while T3 Code is open.
To wake it, or to connect another device: crablet t3 ${name}
When you are done: crablet delete ${name}
T3 Code's app keeps it in its list until you remove it there, under Settings > Environments.`

const NO_AGENT = (name: string) => `
It has no agent yet. Install one and sign in to it in: crablet shell ${name}
For one that is there from the start, leave out --repo, and run crablet t3 in the repository's folder on this computer.`

/**
 * What the task starts from if the person didn't say: what is saved for the
 * repository in this folder. Null if they left while they prepared that.
 */
async function withSource(options: Options): Promise<Options | null> {
  if (options.repo || options.snapshot || options.fork) return options
  const source = await findSource()
  if (process.exitCode) return null
  if (!source)
    throw new CliError(
      "Say what to work on",
      "Run this in a terminal, in the folder of a repository from GitHub, and it gets a sandbox ready with you. Or use --repo you/project, --fork or --snapshot."
    )
  const repo = await gitHubRepo()
  return {
    ...source,
    ...options,
    internet: source.internet && options.internet,
    // Not needed if the sandbox has one, but it can have several.
    ...(repo && { repo: `https://github.com/${repo}` }),
  }
}

/** The live sandbox of that task, if there is one. */
async function findTask(name: string): Promise<SandboxRef | null> {
  const crablet = await client()
  if (name.startsWith("sbx_")) return finder(crablet)(name)
  const host = toHostPart(name)
  const found = (await liveSandboxes(crablet)).filter(
    (info) => host && toHostPart(info.name ?? "") === host
  )
  // Which one it means is for the finder to ask.
  if (found.length > 1) return finder(crablet, { normalize: toHostPart })(name)
  return found[0] ? crablet.sandbox(found[0].id) : null
}

async function t3(name: string, options: Options) {
  const existing = await findTask(name)
  if (existing) {
    if (options.repo || options.snapshot || options.fork)
      warn(`${name} is there already, so this goes on with it.`)
    const server = await serve(existing, name)
    warn(afterwards(quote(name)))
    return show(server, options)
  }
  const task = await withSource(options)
  if (!task) return
  let server: Server | undefined
  await startTask(name, task, async (started, signal) => {
    const { sandbox, folder, branch, startedFrom } = started
    server = await serve(sandbox, name, folder, signal)
    warn(
      `${folder} is on ${startedFrom ? `the new branch ${branch}, from ${startedFrom}` : `the branch ${branch}`}.
${task.snapshot || task.fork ? "" : NO_AGENT(quote(name))}${afterwards(quote(name))}`
    )
  })
  if (server) await show(server, options)
}

export function addT3Command(program: Command) {
  const command = program
    .command("t3")
    .summary("Start a sandbox for one task, and open it in T3 Code")
    .description(
      `Start a sandbox for one task, with your repository on a branch of its own, and open it in T3 Code on this computer. Without the app, it opens in your browser.

Run it in the folder of your repository. The first time there, it gets a sandbox ready with you that has the repository, a token to push with, and your agent, signed in. Each task starts as a copy of that one. crablet orca setup changes it. To start from something else, use --repo, --fork or --snapshot.

If the task has a sandbox already, this wakes it and opens it again.

It is crablet task with T3 Code's server on top, so that it needs no SSH: the app connects to a URL of the sandbox. Anyone can reach that URL, but only devices that you paired get in.`
    )
    .argument("<name>", "a name for the task, such as fix-login")
  addTaskOptions(command)
    .option("--web", "open it in the browser, also if the app is there")
    .option(
      "--link",
      "print a link that pairs one device, such as a phone, instead of opening it"
    )
    .addHelpText(
      "after",
      `
Examples:
  crablet t3 fix-login
  crablet t3 fix-login --snapshot project
  crablet t3 fix-login --repo you/project
  crablet t3 fix-login --link`
    )
    .action(t3)
}
