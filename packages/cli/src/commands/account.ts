// login, logout, status

import { ApiError } from "@crablethq/sdk"
import type { Command } from "commander"

import {
  browserCommand,
  endLogin,
  finishLogin,
  openBrowser,
  startLogin,
} from "../browser-login.ts"
import { client, clientWith } from "../client.ts"
import {
  API_KEYS_PAGE,
  apiUrl,
  configFile,
  findApiKey,
  saveApiKey,
} from "../config.ts"
import { CliError } from "../errors.ts"
import { details, plain, print, printJson, warn } from "../output.ts"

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

async function login({
  apiKey,
  browser,
}: {
  /** True if the option has no value. */
  apiKey?: string | true
  browser: boolean
}) {
  if (apiKey) await loginWithKey(apiKey === true ? await readKey() : apiKey)
  else await loginInBrowser(browser)
  if (process.env.CRABLET_API_KEY)
    warn("CRABLET_API_KEY is set too, and is used instead of the saved key.")
}

async function loginInBrowser(open: boolean) {
  const { env } = process
  // Before anyone approves a key that couldn't be saved.
  await findApiKey({ ...env, CRABLET_API_KEY: undefined })
  const started = await startLogin(env)
  const command = open ? browserCommand(env) : null
  warn(
    command
      ? "Approve the login in your browser. If it doesn't open, go to:"
      : "Approve the login in a browser, on any computer:"
  )
  warn(`\n  ${started.url}\n`)
  warn(`Check that the page shows this code: ${started.code}`)
  if (command) openBrowser(command, started.url)
  const { apiKey, workspace } = await finishLogin(env, started)
  const old = await saveApiKey(env, apiKey, { madeByLogin: true })
  // The new one takes its place.
  if (old?.madeByLogin) await endLogin(env, old.apiKey)
  warn(
    `Signed in to ${plain(workspace.name)}. The key is saved in ${configFile(env)}`
  )
}

async function readKey(): Promise<string> {
  if (!process.stdin.isTTY) return readAll()
  warn(`Create an API key at ${API_KEYS_PAGE}`)
  return askHidden("API key: ")
}

async function loginWithKey(text: string) {
  const { env } = process
  // Some terminals wrap what is pasted in codes of their own.
  const apiKey = text.replace(/\x1b\[20[01]~/g, "").trim()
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
  const old = await saveApiKey(env, apiKey)
  if (old?.madeByLogin && old.apiKey !== apiKey) await endLogin(env, old.apiKey)
  warn(`Signed in. The key is saved in ${configFile(env)}`)
}

async function logout() {
  const { env } = process
  const old = await saveApiKey(env, null)
  if (!old) warn("No key is saved.")
  else if (old.madeByLogin && (await endLogin(env, old.apiKey)))
    warn("Signed out. The key is deleted.")
  else {
    warn("Signed out. The saved key is deleted here.")
    warn(`To stop the key from working, delete it at ${API_KEYS_PAGE}`)
  }
  if (env.CRABLET_API_KEY) warn("CRABLET_API_KEY is still set, and is used.")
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
    .summary("Sign in with your browser, or with an API key")
    .description(
      "Sign in on this computer.\n\nOpens your browser, where you pick a workspace and approve. That makes a new API key, which is saved in a file that only you can read. CRABLET_API_KEY works without signing in, and wins over the saved key."
    )
    .option(
      "--api-key [key]",
      "sign in with this key instead. Without a value, asks for it or reads it from stdin, so it doesn't stay in your shell's history"
    )
    .option("--no-browser", "only print the address to open")
    .action(login)
  program
    .command("logout")
    .description("Sign out, and delete the key that login made")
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
