// Turns what people type into what the API takes. Error messages never include
// the value of an environment variable.

import path from "node:path"

import { CliError } from "./errors.ts"

export type Env = Record<string, string | undefined>

const UNIT_SECONDS = { s: 1, m: 60, h: 3600 }

/** `90s`, `10m`, `1h`, or a plain number of seconds. */
export function parseDuration(text: string): number {
  const match = /^(\d{1,6})(s|m|h)?$/.exec(text)
  if (!match)
    throw new CliError(
      `"${text}" isn't a duration. Write it like 90s, 10m or 1h.`
    )
  return Number(match[1]) * UNIT_SECONDS[(match[2] ?? "s") as "s" | "m" | "h"]
}

/** `KEY=value`, or `KEY` to pass on the value it has here. */
export function parseEnv(
  entries: readonly string[],
  env: Env
): Record<string, string> {
  const result: Record<string, string> = {}
  for (const entry of entries) {
    const equals = entry.indexOf("=")
    const name = equals < 0 ? entry : entry.slice(0, equals)
    if (!name)
      throw new CliError("--env needs a name: --env KEY=value or --env KEY")
    result[name] =
      equals < 0 ? variable(env, name, "--env") : entry.slice(equals + 1)
  }
  return result
}

/** `team=web`. The value can be empty. */
export function parseLabels(
  entries: readonly string[]
): Record<string, string> {
  return Object.fromEntries(
    entries.map((entry) => {
      const equals = entry.indexOf("=")
      if (equals < 1)
        throw new CliError(
          `"${entry}" isn't a label. Write it like --label team=web.`
        )
      return [entry.slice(0, equals), entry.slice(equals + 1)]
    })
  )
}

function variable(env: Env, name: string, option: string): string {
  const value = env[name]
  if (value === undefined)
    throw new CliError(`${option}: the environment variable ${name} isn't set`)
  return value
}

export interface Secret {
  host: string
  header: string
  value: string
  env?: string
}

/**
 * `host=VARIABLE` sends the token in VARIABLE as `Authorization: Bearer`, and
 * `host:Header=VARIABLE` sends VARIABLE as the header's whole value. It takes a
 * variable's name, not a value, so that secrets stay out of the shell's history,
 * the process list and an agent's transcript. Programs in the sandbox find the
 * same variable, with a placeholder. Not for github.com: Git doesn't look for
 * one, and others would send the placeholder to api.github.com.
 */
export function parseSecret(entry: string, env: Env): Secret {
  const match = /^([^=:\s]+)(?::([^=:\s]+))?=([A-Za-z_][A-Za-z0-9_]*)$/.exec(
    entry
  )
  // What was typed may hold the secret itself, so it isn't repeated.
  if (!match)
    throw new CliError(
      "--secret takes a host and the name of an environment variable",
      "For example --secret api.github.com=GITHUB_TOKEN, or --secret api.example.com:X-Api-Key=EXAMPLE_KEY"
    )
  const [, host = "", header, name = ""] = match
  const value = variable(env, name, "--secret")
  if (header) return { host, header, value, env: name }
  return host.toLowerCase() === "github.com"
    ? githubSecret(value)
    : {
        host,
        header: "Authorization",
        value: `Bearer ${value}`,
        env: name,
      }
}

/** Git signs in with Basic: https://github.com takes a token as the password. */
export const githubSecret = (token: string): Secret => ({
  host: "github.com",
  header: "Authorization",
  value: `Basic ${Buffer.from(`x-access-token:${token}`).toString("base64")}`,
})

/** Where commands start, and what paths in a sandbox are relative to. */
export const WORKSPACE_DIR = "/workspace"
/** Where `~` is for root, the user that most sandboxes have. */
export const HOME_DIR = "/root"

export type Location =
  | { sandbox: null; path: string }
  | {
      /** Its name or ID, as it was typed. */
      sandbox: string
      path: string
      /** It was written as a folder, such as `out/`. */
      isFolder: boolean
      /** It was written as what is in a folder, such as `out/.`. */
      isContents: boolean
      /** It starts with `~`, taken as root's until the sandbox is known. */
      isInHome: boolean
    }

/**
 * `sandbox:path` is in a sandbox; anything else is here. As with scp, a file
 * here with a colon in its name needs a slash before it, such as `./a:b`.
 */
export function parseLocation(
  text: string,
  platform: string = process.platform
): Location {
  const match = /^([^:/\\]+):(.*)$/s.exec(text)
  // C:\folder is a drive.
  if (!match || (platform === "win32" && match[1]?.length === 1))
    return { sandbox: null, path: text }
  const [, sandbox = "", typed = ""] = match
  const resolved = path.posix.resolve(
    WORKSPACE_DIR,
    typed.replace(/^~(?=\/|$)/, HOME_DIR)
  )
  return {
    sandbox,
    path: resolved,
    isFolder: /(^|\/)\.{0,2}$/.test(typed) || typed === "~",
    isContents: isContents(typed),
    isInHome: /^~(?=\/|$)/.test(typed),
  }
}

/** `.` and `folder/.` stand for what is in the folder, as with `cp -r`. */
export const isContents = (typed: string) => /(^|[/\\])\.{1,2}$/.test(typed)

/** One word for a POSIX shell. */
export function quote(word: string): string {
  return /^[\w@%+=:,./-]+$/.test(word)
    ? word
    : `'${word.replaceAll("'", `'\\''`)}'`
}

/**
 * The command to run. One word is a line of shell, so `"npm test && ls"` works;
 * several are a program and its arguments, passed on exactly as they are here.
 */
export function toCommand(words: readonly string[]): string {
  const [first, ...rest] = words[0] === "--" ? words.slice(1) : words
  if (first === undefined || first.trim() === "")
    throw new CliError(
      "Say which command to run",
      'For example: crablet run -- npm test, or crablet run "npm test && npm run build"'
    )
  return rest.length ? [first, ...rest].map(quote).join(" ") : first
}
