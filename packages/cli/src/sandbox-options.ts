// The options that describe a new sandbox, shared by `create` and `run`.

import type { Crablet, CreateSandboxOptions, SandboxSize } from "@crablethq/sdk"
import { InvalidArgumentError, Option, type Command } from "commander"

import { CliError } from "./errors.ts"
import { parseDuration, parseLabels, parseSecret, type Env } from "./parse.ts"

export const collect = (value: string, all: string[] = []) => [...all, value]

/** Which numbers go together is for the API to say. */
function parseSize(value: string): SandboxSize {
  if (!/^(small|medium|large|\d+cpu-\d+g)$/.test(value))
    throw new InvalidArgumentError(
      "Use small, medium, large or your own numbers, such as 2cpu-6g."
    )
  return value as SandboxSize
}

export interface SandboxOptions {
  image?: "base" | "ci"
  size?: SandboxSize
  user?: "root" | "ubuntu"
  timeout?: string
  idleTimeout?: string
  name?: string
  label?: string[]
  snapshot?: string
  allowHost?: string[]
  /** False with --no-internet. */
  internet: boolean
  secret?: string[]
}

/** For `create`, `run` and `resume`. They don't share a default. */
export function addTimeoutOptions(command: Command): Command {
  return command
    .option(
      "--idle-timeout <duration>",
      "pause it after this long without use, 1m to 24h, or never"
    )
    .option(
      "--timeout <duration>",
      "delete it after this long, used or not, at most 24h. It pauses before that only with --idle-timeout too"
    )
}

export function toTimeouts(options: {
  timeout?: string
  idleTimeout?: string
}): { timeoutSeconds?: number; idleTimeoutSeconds?: number } {
  const { timeout, idleTimeout } = options
  return {
    ...(timeout && { timeoutSeconds: parseDuration(timeout) }),
    ...(idleTimeout && {
      idleTimeoutSeconds:
        idleTimeout === "never" ? 0 : parseDuration(idleTimeout),
    }),
  }
}

export function addSandboxOptions(
  command: Command,
  /** False: the command takes the name as an argument. */
  { named = true } = {}
): Command {
  if (named) command.option("--name <name>", "a name, to use instead of its ID")
  return addTimeoutOptions(command)
    .addOption(
      new Option(
        "--image <image>",
        "base, or ci with the tools of GitHub Actions jobs (default: base)"
      ).choices(["base", "ci"])
    )
    .option(
      "--size <size>",
      "small, medium or large: 2, 4 or 8 vCPU with 4, 8 or 16 GiB. Or your own numbers, such as 2cpu-6g (default: small)",
      parseSize
    )
    .option(
      "--label <key=value>",
      "a label, for finding it with crablet list --label (repeatable)",
      collect
    )
    .addOption(
      new Option(
        "--user <user>",
        "who works in it: root, or ubuntu, which has sudo, for programs that refuse to run as root (default: root)"
      ).choices(["root", "ubuntu"])
    )
    .option(
      "--snapshot <snapshot>",
      "start from this snapshot's files: its ID, or the newest with this name"
    )
    .option(
      "--allow-host <host>",
      "reach only this host and others you name, such as *.npmjs.org (repeatable)",
      collect
    )
    .option("--no-internet", "reach nothing but hosts that have a --secret")
    .option(
      "--secret <host=VARIABLE>",
      "sign requests to a host with the token in a local environment variable, without the sandbox seeing it (repeatable)",
      collect
    )
}

export const SANDBOX_HELP = `
Secrets:
  --secret api.github.com=GITHUB_TOKEN           sends "Authorization: Bearer <token>"
  --secret github.com=GITHUB_TOKEN               signs in git clone over https
  --secret api.example.com:X-Api-Key=MY_KEY      sends the variable as that header
The sandbox has a variable with the same name, which holds a placeholder. Not
for github.com, because Git doesn't look for one.`

/**
 * Checks everything that can be checked here. `snapshotId` is what was typed,
 * until withSnapshot() looked it up.
 */
export function toCreateOptions(
  options: SandboxOptions,
  env: Env
): CreateSandboxOptions {
  const { image, size, user, name, snapshot } = options
  if (snapshot && image)
    throw new CliError("--image and --snapshot don't go together")
  if (snapshot && user)
    throw new CliError(
      "--user and --snapshot don't go together",
      "A sandbox from a snapshot has the user that the snapshot was taken with."
    )
  if (options.allowHost && !options.internet)
    throw new CliError("--allow-host and --no-internet don't go together")
  const allowedHosts = options.internet ? options.allowHost : []
  const secrets = options.secret?.map((entry) => parseSecret(entry, env))
  return {
    ...(image && { image }),
    ...(size && { size }),
    ...(user && { user }),
    ...(name && { name }),
    ...(options.label && { labels: parseLabels(options.label) }),
    ...(snapshot && { snapshotId: snapshot }),
    ...toTimeouts(options),
    ...((allowedHosts || secrets) && { network: { allowedHosts, secrets } }),
  }
}

/** With the snapshot's ID, if its name was given. */
export async function withSnapshot(
  crablet: Crablet,
  options: CreateSandboxOptions
): Promise<CreateSandboxOptions> {
  const { snapshotId: typed } = options
  if (!typed || typed.startsWith("snap_")) return options
  // The newest come first. One that isn't ready can't start anything.
  for await (const { id, name, status } of crablet.snapshots.all())
    if (name?.trim() === typed.trim() && status === "ready")
      return { ...options, snapshotId: id }
  throw new CliError(
    `No snapshot has the name "${typed}"`,
    "See the ones there are with crablet snapshot list."
  )
}
