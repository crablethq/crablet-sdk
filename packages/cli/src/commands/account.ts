// login, logout, status

import { ApiError } from "@crablethq/sdk"
import type { Command } from "commander"

import { client, clientWith } from "../client.ts"
import {
  API_KEYS_PAGE,
  apiUrl,
  configFile,
  findApiKey,
  forgetApiKey,
  saveApiKey,
} from "../config.ts"
import { CliError } from "../errors.ts"
import { details, print, printJson, warn } from "../output.ts"

/** Reads a line from the terminal without showing it. */
async function askHidden(question: string): Promise<string> {
  const { stdin, stderr } = process
  stderr.write(question)
  stdin.setRawMode(true)
  let typed = ""
  try {
    for await (const chunk of stdin.setEncoding("utf8")) {
      for (const char of chunk as string) {
        if (char === "\r" || char === "\n") return typed
        if (char === "\x03" || char === "\x04") throw new CliError("Canceled")
        if (char === "\x7f" || char === "\b") typed = typed.slice(0, -1)
        else typed += char
      }
    }
    return typed
  } finally {
    stdin.setRawMode(false)
    stderr.write("\n")
  }
}

async function readAll(): Promise<string> {
  let text = ""
  for await (const chunk of process.stdin.setEncoding("utf8")) text += chunk
  return text
}

async function login() {
  const { isTTY } = process.stdin
  if (isTTY) warn(`Create an API key at ${API_KEYS_PAGE}`)
  // Some terminals wrap what is pasted in codes of their own.
  const apiKey = (isTTY ? await askHidden("API key: ") : await readAll())
    .replace(/\x1b\[20[01]~/g, "")
    .trim()
  if (!apiKey) throw new CliError("There was no API key to read")
  if (!/^[!-~]+$/.test(apiKey))
    throw new CliError("That doesn't look like an API key")
  try {
    await clientWith(apiKey).sandboxes.list()
  } catch (error) {
    if (error instanceof ApiError && error.status === 401)
      throw new CliError("That API key doesn't work", `See ${API_KEYS_PAGE}`)
    throw error
  }
  await saveApiKey(process.env, apiKey)
  warn(`Signed in. The key is saved in ${configFile(process.env)}`)
  if (process.env.CRABLET_API_KEY)
    warn("CRABLET_API_KEY is set too, and is used instead of the saved key.")
}

async function logout() {
  const forgot = await forgetApiKey(process.env)
  warn(
    forgot ? "Signed out. The saved key is deleted here." : "No key is saved."
  )
  if (forgot)
    warn(`To stop the key from working, delete it at ${API_KEYS_PAGE}`)
  if (process.env.CRABLET_API_KEY)
    warn("CRABLET_API_KEY is still set, and is used.")
}

async function status({ json }: { json?: boolean }) {
  const crablet = await client()
  const { live, liveLimit } = await crablet.sandboxes.list()
  const found = await findApiKey(process.env)
  const url = apiUrl(process.env)
  if (json)
    return printJson({ apiUrl: url, apiKeyFrom: found?.from, live, liveLimit })
  await print(
    details({
      API: url,
      "API key":
        found?.from === "environment"
          ? "from CRABLET_API_KEY"
          : `from ${configFile(process.env)}`,
      Sandboxes: `${live} live, of at most ${liveLimit}`,
    })
  )
}

export function addAccountCommands(program: Command) {
  program.commandsGroup("Account:")
  program
    .command("login")
    .summary("Save an API key on this computer")
    .description(
      "Save an API key on this computer.\n\nAsks for the key, or reads it from stdin. It is checked first, and saved in a file that only you can read. CRABLET_API_KEY works without signing in, and wins over the saved key."
    )
    .action(login)
  program
    .command("logout")
    .description("Delete the API key that is saved on this computer")
    .action(logout)
  program
    .command("status")
    .description("Check that the API key works, and count live sandboxes")
    .option("--json", "print JSON")
    .action(status)
  program
    .command("usage")
    .description("Show what the workspace used this calendar month (UTC)")
    .option("--json", "print JSON")
    .action(usage)
}

async function usage({ json }: { json?: boolean }) {
  const used = await (await client()).usage()
  if (json) return printJson(used)
  const hours = (seconds: number) =>
    (seconds / 3600).toLocaleString("en", { maximumFractionDigits: 1 })
  await print(
    details({
      Since: used.since.slice(0, 10),
      Sandboxes: String(used.starts),
      vCPU: `${hours(used.vcpuSeconds)} hours`,
      Memory: `${hours(used.memoryGbSeconds)} GB-hours`,
      Disk: `${hours(used.storageGbSeconds)} GB-hours`,
      // The outbound traffic isn't always measured.
      Egress:
        used.egressBytes === null
          ? null
          : `${(used.egressBytes / 1e9).toFixed(2)} GB`,
    })
  )
}
