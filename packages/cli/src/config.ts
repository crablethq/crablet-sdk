// The API key: from CRABLET_API_KEY, or saved by `crablet login` in a file that
// only its owner can read.

import { chmod, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"

import { CliError } from "./errors.ts"
import type { Env } from "./parse.ts"

export const DEFAULT_API_URL = "https://api.crablet.dev"
export const API_KEYS_PAGE = "https://crablet.dev/dashboard/api-keys"

export function apiUrl(env: Env): string {
  const text = env.CRABLET_API_URL || DEFAULT_API_URL
  let url: URL
  try {
    url = new URL(text)
  } catch {
    throw new CliError("CRABLET_API_URL isn't a URL")
  }
  const isLocal = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)
  if (url.protocol !== "https:" && !(url.protocol === "http:" && isLocal))
    throw new CliError("CRABLET_API_URL must start with https://")
  return url.href.replace(/\/+$/, "")
}

export function configFile(env: Env): string {
  const base =
    env.XDG_CONFIG_HOME ||
    (process.platform === "win32" && env.APPDATA) ||
    path.join(os.homedir(), ".config")
  return path.join(base, "crablet", "config.json")
}

/** Each key is saved with the API it is for, and only ever sent there. */
interface Config {
  apiKeys: Record<string, string>
}

async function readConfig(env: Env): Promise<Config> {
  const file = configFile(env)
  let text: string
  try {
    text = await readFile(file, "utf8")
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT")
      return { apiKeys: {} }
    throw new CliError(`Can't read ${file}: ${(error as Error).message}`)
  }
  try {
    const apiKeys = JSON.parse(text).apiKeys ?? {}
    if (typeof apiKeys === "object") return { apiKeys }
  } catch {
    // Not JSON. The parser's message would quote the file, keys and all.
  }
  throw new CliError(
    `${file} is damaged`,
    "Delete it, then run crablet login again."
  )
}

async function writeConfig(env: Env, config: Config): Promise<void> {
  const file = configFile(env)
  if (!Object.keys(config.apiKeys).length) return rm(file, { force: true })
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 })
  const temporary = `${file}.${process.pid}.tmp`
  await writeFile(temporary, `${JSON.stringify(config, null, 2)}\n`, {
    mode: 0o600,
  })
  await chmod(temporary, 0o600)
  await rename(temporary, file)
}

export async function findApiKey(
  env: Env
): Promise<{ apiKey: string; from: "environment" | "login" } | null> {
  if (env.CRABLET_API_KEY)
    return { apiKey: env.CRABLET_API_KEY.trim(), from: "environment" }
  const apiKey = (await readConfig(env)).apiKeys[apiUrl(env)]
  return apiKey ? { apiKey, from: "login" } : null
}

export async function saveApiKey(env: Env, apiKey: string): Promise<void> {
  const { apiKeys } = await readConfig(env)
  await writeConfig(env, { apiKeys: { ...apiKeys, [apiUrl(env)]: apiKey } })
}

/** Whether there was a key to forget. */
export async function forgetApiKey(env: Env): Promise<boolean> {
  const { apiKeys } = await readConfig(env)
  const url = apiUrl(env)
  if (!(url in apiKeys)) return false
  delete apiKeys[url]
  await writeConfig(env, { apiKeys })
  return true
}
