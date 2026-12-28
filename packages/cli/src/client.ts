import { readFileSync } from "node:fs"

import { Crablet } from "@crablethq/sdk"

import { apiUrl, findApiKey } from "./config.ts"
import { CliError } from "./errors.ts"

export const VERSION: string = JSON.parse(
  readFileSync(new URL("../package.json", import.meta.url), "utf8")
).version

export function clientWith(apiKey: string): Crablet {
  return new Crablet({
    apiKey,
    baseUrl: apiUrl(process.env),
    userAgent: `crablet-cli/${VERSION}`,
  })
}

/** Signed in with the key from the environment or from `crablet login`. */
export async function client(): Promise<Crablet> {
  const found = await findApiKey(process.env)
  if (!found)
    throw new CliError(
      "You aren't signed in",
      "Run crablet login, or set CRABLET_API_KEY."
    )
  return clientWith(found.apiKey)
}
