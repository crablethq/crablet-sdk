// The options that describe a new sandbox, shared by `create` and `run`.

import type { CreateSandboxOptions } from "@crablethq/sdk"
import { Option, type Command } from "commander"

import { CliError } from "./errors.ts"
import { parseDuration, parseSecret, type Env } from "./parse.ts"

export const collect = (value: string, all: string[] = []) => [...all, value]

export interface SandboxOptions {
  image?: "base" | "ci"
  size?: "small" | "medium" | "large"
  timeout?: string
  idleTimeout?: string
  name?: string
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
      "pause it after this long without use, 1m to 1h"
    )
    .option(
      "--timeout <duration>",
      "delete it after this long, used or not, at most 1h"
    )
}

export function toTimeouts(options: {
  timeout?: string
  idleTimeout?: string
}): { timeoutSeconds?: number; idleTimeoutSeconds?: number } {
  const { timeout, idleTimeout } = options
  if (timeout && idleTimeout)
    throw new CliError("--timeout and --idle-timeout don't go together")
  return {
    ...(timeout && { timeoutSeconds: parseDuration(timeout) }),
    ...(idleTimeout && { idleTimeoutSeconds: parseDuration(idleTimeout) }),
  }
}

export function addSandboxOptions(command: Command): Command {
  return addTimeoutOptions(command)
    .addOption(
      new Option(
        "--image <image>",
        "base, or ci with Docker and build tools (default: base)"
      ).choices(["base", "ci"])
    )
    .addOption(
      new Option(
        "--size <size>",
        "2, 4 or 8 vCPU with 4, 8 or 16 GiB (default: small)"
      ).choices(["small", "medium", "large"])
    )
    .option("--name <name>", "a name, to use instead of its ID")
    .option("--snapshot <id>", "start from this snapshot's files")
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
  --secret api.example.com:X-Api-Key=MY_KEY      sends the variable as that header`

export function toCreateOptions(
  options: SandboxOptions,
  env: Env
): CreateSandboxOptions {
  const { image, size, name, snapshot } = options
  if (snapshot && image)
    throw new CliError("--image and --snapshot don't go together")
  if (options.allowHost && !options.internet)
    throw new CliError("--allow-host and --no-internet don't go together")
  const allowedHosts = options.internet ? options.allowHost : []
  const secrets = options.secret?.map((entry) => parseSecret(entry, env))
  return {
    ...(image && { image }),
    ...(size && { size }),
    ...(name && { name }),
    ...(snapshot && { snapshotId: snapshot }),
    ...toTimeouts(options),
    ...((allowedHosts || secrets) && { network: { allowedHosts, secrets } }),
  }
}
