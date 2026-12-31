// ssh, ssh-setup and ssh-proxy

import { spawn } from "node:child_process"
import { once } from "node:events"
import { realpathSync } from "node:fs"
import { access, link, mkdir, readFile, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { Readable, Writable } from "node:stream"
import { setTimeout as sleep } from "node:timers/promises"
import { fileURLToPath } from "node:url"

import { ApiError, type SandboxRef, type SshConnection } from "@crablethq/sdk"
import type { Command } from "commander"

import { client } from "../client.ts"
import { configFile, findApiKey } from "../config.ts"
import { CliError } from "../errors.ts"
import { finder, findSandbox, SANDBOX, toHostPart } from "../find.ts"
import { print, warn } from "../output.ts"
import { quote, type Env } from "../parse.ts"
import { APP_SUFFIX, SUFFIX } from "../start-task.ts"

/** The user that each sandbox has for this. */
export const USER = "crablet"

const sshFolder = (env: Env) => path.join(path.dirname(configFile(env)), "ssh")

async function run(program: string, args: string[]): Promise<void> {
  const child = spawn(program, args, { stdio: ["ignore", 2, 2] })
  let code: number | null
  try {
    ;[code] = await once(child, "close")
  } catch (error) {
    throw new CliError(
      `Couldn't start ${program}: ${(error as Error).message}`,
      "crablet ssh needs OpenSSH on this computer."
    )
  }
  if (code !== 0) throw new CliError(`${program} failed`)
}

/** Makes a key for sandboxes only, the first time. Returns its file. */
async function ensureKey(env: Env): Promise<string> {
  const folder = sshFolder(env)
  const file = path.join(folder, "id_ed25519")
  const exists = await readFile(`${file}.pub`).catch(() => null)
  if (exists) return file
  await mkdir(folder, { recursive: true, mode: 0o700 })
  const temporary = `${file}.${process.pid}`
  await run("ssh-keygen", [
    ...["-q", "-t", "ed25519", "-N", "", "-C", "crablet"],
    ...["-f", temporary],
  ])
  try {
    // Fails if another crablet was faster. The public half goes last, so that
    // whoever finds it finds both.
    await link(temporary, file)
    await link(`${temporary}.pub`, `${file}.pub`)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error
  } finally {
    await rm(temporary, { force: true })
    await rm(`${temporary}.pub`, { force: true })
  }
  return file
}

/**
 * This crablet, as a command that still works after an update: Homebrew keeps
 * each version in a folder of its own, and a link to the newest one.
 */
export function selfCommand(program: string, module: string): string[] {
  const stable = program.replace(
    /^(.*)\/Cellar\/([^/]+)\/[^/]+\//,
    "$1/opt/$2/"
  )
  return module.includes("/$bunfs/")
    ? [stable]
    : [
        stable,
        path.resolve(path.dirname(module), `../main${path.extname(module)}`),
      ]
}

/** This crablet, as it runs now. */
export const thisCrablet = () =>
  selfCommand(realpathSync(process.execPath), fileURLToPath(import.meta.url))

/** The words as one line for the shell that SSH starts the proxy with. */
function proxyCommand(words: string[], env: Env): string {
  // Fixed, because an app can have other ones than the terminal that this is
  // written from, and would then find another key.
  const settings = [
    `XDG_CONFIG_HOME=${path.dirname(path.dirname(configFile(env)))}`,
    ...(env.CRABLET_API_URL ? [`CRABLET_API_URL=${env.CRABLET_API_URL}`] : []),
  ]
  const line =
    process.platform === "win32"
      ? words.map((word) => `"${word}"`)
      : ["env", ...settings, ...words].map(quote)
  return `${line.join(" ").replaceAll("%", "%%")} ssh-proxy %n`
}

/** How SSH gets to a sandbox. */
async function sshOptions(env: Env): Promise<[name: string, value: string][]> {
  return [
    ["User", USER],
    ["ProxyCommand", proxyCommand(thisCrablet(), env)],
    ["IdentityFile", `"${await ensureKey(env)}"`],
    ["IdentitiesOnly", "yes"],
    // The connection goes through Crablet's API over HTTPS, which already makes
    // sure that it ends at the right sandbox.
    ["StrictHostKeyChecking", "no"],
    ["UserKnownHostsFile", "/dev/null"],
    ["LogLevel", "ERROR"],
    ["ServerAliveInterval", "15"],
  ]
}

async function ssh(id: string, args: string[]) {
  // Here, so that a wrong name gets a clear answer.
  const sandbox = await findSandbox(id)
  const options = await sshOptions(process.env)
  // Ctrl-C is for what runs in the sandbox.
  process.on("SIGINT", () => {})
  const child = spawn(
    "ssh",
    [
      ...options.flatMap(([name, value]) => ["-o", `${name}=${value}`]),
      `${sandbox.id}${SUFFIX}`,
      ...args,
    ],
    { stdio: "inherit" }
  )
  let code: number | null
  try {
    ;[code] = await once(child, "close")
  } catch (error) {
    throw new CliError(
      `Couldn't start ssh: ${(error as Error).message}`,
      "crablet ssh needs OpenSSH on this computer."
    )
  }
  process.exitCode = code ?? 255
}

const userConfig = () => path.join(os.homedir(), ".ssh", "config")
const includeLine = (env: Env) =>
  `Include "${path.join(sshFolder(env), "config")}"`

/** Whether `ssh-setup` was done here. */
export async function isSshSetUp(env: Env): Promise<boolean> {
  const config = await readFile(userConfig(), "utf8").catch(() => "")
  return config.split(/\r?\n/).includes(includeLine(env))
}

/** Lets every program that uses SSH's configuration connect to sandboxes. */
export async function setUpSsh() {
  const { env } = process
  const found = await findApiKey(env)
  if (found?.from !== "login")
    throw new CliError(
      found
        ? "Other programs can't see your CRABLET_API_KEY"
        : "You aren't signed in",
      found
        ? "Unset it and run crablet login, then run this again."
        : "Run crablet login, then run this again."
    )

  const ours = path.join(sshFolder(env), "config")
  const options = await sshOptions(env)
  await writeFile(
    ours,
    [
      "# Made by crablet ssh-setup, which replaces it.",
      `Host *${SUFFIX}`,
      ...options.map(([name, value]) => `  ${name} ${value}`),
      "",
    ].join("\n"),
    { mode: 0o600 }
  )

  const theirs = userConfig()
  const include = includeLine(env)
  const before = await readFile(theirs, "utf8").catch(
    (error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return ""
      throw new CliError(`Can't read ${theirs}: ${error.message}`)
    }
  )
  if (!before.split(/\r?\n/).includes(include)) {
    try {
      await mkdir(path.dirname(theirs), { recursive: true, mode: 0o700 })
      // First, because behind a Host line it would only count for that host.
      await writeFile(theirs, `${include}\n${before && `\n${before}`}`, {
        mode: 0o600,
      })
    } catch (error) {
      throw new CliError(
        `Can't change ${theirs}: ${(error as Error).message}`,
        `Put this on its first line yourself:\n${include}`
      )
    }
    warn(`Added a line to ${theirs}`)
  }
}

async function setup() {
  await setUpSsh()
  await print(
    `This computer can now connect to your sandboxes over SSH.

The address of a sandbox is its name with ${SUFFIX} behind it. For one named my-app:

  Terminal:  ssh my-app${SUFFIX}
  VS Code:   code --remote ssh-remote+my-app${SUFFIX} /workspace

To see the names of your sandboxes: crablet list
For other editors and apps: https://docs.crablet.dev/guides/ssh`
  )
}

/**
 * How long an app waits for the answer that its sandbox is paused or gone. Orca
 * tries again at once, whatever the answer, and otherwise did so ten times a
 * second.
 */
const APP_ANSWER_MS = 15_000

/** Waits before an app gets its answer: until ssh gives up, at most. */
async function holdApp() {
  const timer = new AbortController()
  const { signal } = timer
  const waited = sleep(APP_ANSWER_MS, undefined, { signal }).catch(() => {})
  await Promise.race([waited, once(process.stdin.resume(), "close")])
  // A timer that still runs would keep this program open.
  timer.abort()
  process.stdin.destroy()
}

/**
 * An empty file for each deleted sandbox that something still connected to.
 * Some apps try again for days, and this answers them without asking the API. A
 * deleted sandbox never comes back, so a file is never wrong later.
 */
const goneFile = (env: Env, id: string) => path.join(sshFolder(env), "gone", id)

const isKnownGone = (env: Env, id: string) =>
  access(goneFile(env, id)).then(
    () => true,
    () => false
  )

/** Asks the API. A sandbox that is still starting couldn't resume either. */
async function isGone(sandbox: SandboxRef): Promise<boolean> {
  const info = await sandbox.get().catch(() => null)
  return info?.status === "stopping" || info?.status === "stopped"
}

async function rememberGone(env: Env, id: string) {
  const file = goneFile(env, id)
  try {
    await mkdir(path.dirname(file), { recursive: true, mode: 0o700 })
    await writeFile(file, "", { mode: 0o600 })
  } catch {
    // The next try asks the API again.
  }
}

const goneError = (id: string) =>
  new CliError(
    `Sandbox ${id} was deleted`,
    "If an app keeps trying to connect, remove this host there."
  )

/** SSH's ProxyCommand: its stdin and stdout are the connection. */
async function proxy(host: string) {
  const background = host.endsWith(APP_SUFFIX)
  const suffix = [APP_SUFFIX, SUFFIX, ""].find((end) => host.endsWith(end))!
  const find = finder(await client(), { normalize: toHostPart })
  const [sandbox, publicKey] = await Promise.all([
    find(host.slice(0, host.length - suffix.length)),
    ensureKey(process.env).then((file) => readFile(`${file}.pub`, "utf8")),
  ])
  if (await isKnownGone(process.env, sandbox.id)) {
    if (background) await holdApp()
    throw goneError(sandbox.id)
  }
  let connection: SshConnection
  try {
    connection = await sandbox.connectSsh({
      publicKey: publicKey.trim(),
      background,
    })
  } catch (error) {
    const code = error instanceof ApiError ? error.code : null
    if (code === "sandbox_not_paused" && (await isGone(sandbox))) {
      await rememberGone(process.env, sandbox.id)
      if (background) await holdApp()
      throw goneError(sandbox.id)
    }
    if (!background || code !== "sandbox_not_running") throw error
    await holdApp()
    throw new CliError(
      "The sandbox is paused, because nobody used it",
      `To go on: crablet resume ${sandbox.id}`
    )
  }
  // Either way may break off when the other one ends.
  const ignore = () => {}
  const input = Readable.toWeb(process.stdin) as ReadableStream<Uint8Array>
  input.pipeTo(connection.writable).catch(ignore)
  await connection.readable
    .pipeTo(Writable.toWeb(process.stdout) as WritableStream<Uint8Array>)
    .catch(ignore)
  process.stdin.destroy()
  const { code, reason } = await connection.closed
  if (code === 1001) throw new CliError("The sandbox paused or stopped")
  // A connection that broke off has no reason.
  if (code !== 1000)
    throw new CliError(reason || "The connection to the sandbox broke off")
}

export function addSshCommands(program: Command) {
  program
    .command("ssh")
    .summary("Connect to a sandbox over SSH")
    .description(
      "Connect to a sandbox over SSH, with the ssh of this computer. What you write behind the sandbox goes to ssh.\n\nThe sandbox resumes if it is paused, and doesn't pause while you are connected."
    )
    .argument("<sandbox>", SANDBOX)
    .argument("[args...]", "options of ssh, or a command to run")
    .passThroughOptions()
    .allowUnknownOption()
    .addHelpText(
      "after",
      `
Examples:
  crablet ssh web
  crablet ssh web -L 3000:localhost:3000
  crablet ssh web uname -a

To connect from an editor or another app: crablet ssh-setup`
    )
    .action(ssh)
  program
    .command("ssh-setup")
    .summary("Let editors and other apps connect over SSH")
    .description(
      `Make every sandbox an SSH host on this computer, for ssh, scp, rsync, editors such as VS Code and Cursor, and whatever else reads ~/.ssh/config. Do it once.\n\nA sandbox's host is its name or ID with ${SUFFIX} behind it, such as web${SUFFIX}. In a name, anything but letters and digits becomes a hyphen.\n\nThis adds one line to ~/.ssh/config. Delete it to undo this.`
    )
    .action(setup)
  program
    .command("ssh-proxy", { hidden: true })
    .description("What ssh runs to reach a sandbox")
    .argument("<host>", `such as web${SUFFIX}`)
    .action(proxy)
}
