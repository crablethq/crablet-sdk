// update

import { spawn } from "node:child_process"
import { once } from "node:events"
import { realpathSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

import type { Command } from "commander"

import { CliError } from "../errors.ts"
import { note, warn } from "../output.ts"
import { VERSION } from "../version.ts"

const RELEASES = "https://github.com/crablethq/crablet-sdk/releases"
const INSTALLER = "https://crablet.dev/install.sh"

export type Installation =
  | { from: "homebrew"; brew: string }
  | { from: "script"; folder: string }
  | { from: "npm"; prefix: string }
  | { from: "elsewhere" }

/**
 * How this crablet got here, by where it is. `program` is the executable, or
 * Node.js; `module` is this file, which an executable has inside it.
 */
export function findInstallation(
  program: string,
  module: string
): Installation {
  if (module.includes("/$bunfs/")) {
    const [prefix, inCellar] = program.split("/Cellar/crablet/")
    return inCellar
      ? { from: "homebrew", brew: `${prefix}/bin/brew` }
      : { from: "script", folder: path.dirname(program) }
  }
  // Where npm install -g puts it. pnpm, npx and projects have other places.
  const npm = /^(.*)\/lib\/node_modules\/crablet\/dist\//.exec(module)
  return npm ? { from: "npm", prefix: npm[1]! } : { from: "elsewhere" }
}

/** Whether version `a` is newer than `b`. */
export function isNewer(a: string, b: string): boolean {
  return a.localeCompare(b, "en", { numeric: true }) > 0
}

async function get(url: string, init?: RequestInit): Promise<Response> {
  try {
    return await fetch(url, { ...init, signal: AbortSignal.timeout(30_000) })
  } catch (error) {
    throw new CliError(`Can't reach ${url}: ${(error as Error).message}`)
  }
}

async function latestVersion(): Promise<string> {
  // It redirects to the release, so this needs no API and its rate limit.
  const { headers } = await get(`${RELEASES}/latest`, { redirect: "manual" })
  const version = /\/v(\d+\.\d+\.\d+)$/.exec(headers.get("location") ?? "")?.[1]
  if (!version)
    throw new CliError("Can't find the latest version", `See ${RELEASES}`)
  return version
}

/** Runs a program that talks to the person. stdout stays empty, as always. */
async function run(
  program: string,
  args: string[],
  { input, env }: { input?: string; env?: Record<string, string> } = {}
): Promise<void> {
  const child = spawn(program, args, {
    stdio: [input === undefined ? "inherit" : "pipe", 2, 2],
    env: { ...process.env, ...env },
  })
  child.stdin?.on("error", () => {})
  child.stdin?.end(input)
  let code: number | null
  try {
    ;[code] = await once(child, "close")
  } catch (error) {
    throw new CliError(`Couldn't start ${program}: ${(error as Error).message}`)
  }
  if (code !== 0) throw new CliError("The update failed. Nothing else changed.")
}

async function update() {
  const installation = findInstallation(
    realpathSync(process.execPath),
    fileURLToPath(import.meta.url)
  )
  const latest = await latestVersion()
  if (!isNewer(latest, VERSION)) return warn(`crablet ${VERSION} is the latest`)

  note(`Updating crablet ${VERSION} to ${latest}…`)
  switch (installation.from) {
    case "homebrew":
      await run(installation.brew, ["update", "--quiet"])
      return run(installation.brew, ["upgrade", "crablethq/tap/crablet"])
    case "script": {
      const response = await get(INSTALLER)
      if (!response.ok)
        throw new CliError(`${INSTALLER} answered ${response.status}`)
      return run("sh", [], {
        input: await response.text(),
        env: {
          CRABLET_INSTALL_DIR: installation.folder,
          CRABLET_VERSION: latest,
        },
      })
    }
    case "npm":
      return run("npm", [
        ...["install", "--global", "--prefix", installation.prefix],
        `crablet@${latest}`,
      ])
    case "elsewhere":
      throw new CliError(
        `crablet ${latest} is out, but this one can't update itself`,
        "Update it the way you installed it, such as: npm install -g crablet@latest"
      )
  }
}

export function addUpdateCommand(program: Command) {
  program
    .command("update")
    .alias("upgrade")
    .summary("Update crablet to the latest version")
    .description(
      "Update crablet to the latest version, the way it was installed: with Homebrew, the install script or npm."
    )
    .action(update)
}
