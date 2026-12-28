// Signing in through the browser. The CLI starts a login, a person approves it on
// Crablet's website, and the CLI, which keeps asking, gets an API key made for it.

import { spawn } from "node:child_process"
import os from "node:os"
import { setTimeout as sleep } from "node:timers/promises"

import { apiUrl } from "./config.ts"
import { CliError } from "./errors.ts"
import type { Env } from "./parse.ts"

const OTHER_WAY = "Or sign in with an API key: crablet login --api-key"

export interface Login {
  /** Shown here and in the browser, so the person sees that both are one. */
  code: string
  /** Proves that it was this computer that started the login. */
  secret: string
  /** Where to approve it. */
  url: string
  expiresIn: number
  interval: number
}

type Answer =
  | { status: "pending" }
  | { status: "denied" }
  | { status: "approved"; apiKey: string; workspace: { name: string } }

const post = (env: Env, step: string, body: unknown) =>
  fetch(`${apiUrl(env)}/auth/cli-login/${step}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(30_000),
  })

export async function startLogin(env: Env): Promise<Login> {
  const response = await post(env, "start", { device: os.hostname() }).catch(
    () => null
  )
  if (!response)
    throw new CliError(`Couldn't reach ${apiUrl(env)}`, "Try again.")
  if (response.status === 429)
    throw new CliError("Too many logins from here", "Try again in a minute.")
  if (!response.ok)
    throw new CliError(
      `Couldn't start the login (HTTP ${response.status})`,
      OTHER_WAY
    )
  return (await response.json()) as Login
}

/** Waits for the person's answer. */
export async function finishLogin(
  env: Env,
  { code, secret, expiresIn, interval }: Login
): Promise<{ apiKey: string; workspace: { name: string } }> {
  const deadline = Date.now() + expiresIn * 1000
  let wait = interval
  while (Date.now() < deadline) {
    await sleep(wait * 1000)
    // The network can be gone for a while, like when a laptop sleeps.
    const response = await post(env, "finish", { code, secret }).catch(
      () => null
    )
    wait = interval
    if (response?.ok) {
      const answer = (await response.json()) as Answer
      if (answer.status === "approved") return answer
      if (answer.status === "denied")
        throw new CliError("The login was canceled in the browser")
    } else if (response?.status === 429) {
      wait = Number(response.headers.get("X-Retry-After")) || interval * 5
    } else if (response?.status === 404) {
      break
    } else if (response && response.status < 500) {
      const { message } = await response.json().catch(() => ({}))
      throw new CliError(
        message ?? `Couldn't finish the login (HTTP ${response.status})`,
        OTHER_WAY
      )
    }
  }
  throw new CliError(
    "Nobody approved the login in time",
    "Run crablet login again."
  )
}

/** Makes a key from such a login stop working. False if that failed. */
export async function endLogin(env: Env, apiKey: string): Promise<boolean> {
  const response = await post(env, "end", { apiKey }).catch(() => null)
  return response?.ok ?? false
}

/** The program that opens a page here, or null if there is no browser. */
export function browserCommand(
  env: Env,
  platform: NodeJS.Platform = process.platform,
  release = os.release()
): string[] | null {
  // It would open on the other computer, where nobody sees it.
  if (env.SSH_CONNECTION || env.SSH_TTY) return null
  const windows = ["rundll32.exe", "url.dll,FileProtocolHandler"]
  if (platform === "win32") return windows
  if (platform === "darwin") return ["open"]
  // Linux inside Windows.
  if (/microsoft/i.test(release)) return windows
  return env.DISPLAY || env.WAYLAND_DISPLAY ? ["xdg-open"] : null
}

/** Whoever calls this shows the address too, because opening it can fail. */
export function openBrowser([program, ...args]: string[], url: string): void {
  const child = spawn(program!, [...args, url], {
    detached: true,
    stdio: "ignore",
  })
  child.on("error", () => {})
  child.unref()
}
