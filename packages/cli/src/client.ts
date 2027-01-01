import { Crablet } from "@crablethq/sdk"

import { apiUrl, findApiKey } from "./config.ts"
import { CliError } from "./errors.ts"
import { VERSION } from "./version.ts"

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

/** New network rules for a paused sandbox, which the SDK can't send yet. */
export async function setNetwork(
  sandboxId: string,
  network: {
    allowedHosts: string[] | null
    /** One without a value keeps the one it has. */
    secrets: { host: string; header: string; value?: string; env?: string }[]
  }
): Promise<void> {
  const found = await findApiKey(process.env)
  const response = await fetch(
    `${apiUrl(process.env)}/v1/sandboxes/${sandboxId}`,
    {
      method: "PATCH",
      headers: {
        Authorization: `Bearer ${found?.apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ network }),
    }
  )
  if (response.ok) return
  const { error } = await response.json().catch(() => ({}))
  throw new CliError(
    error?.message ??
      `Couldn't change the sandbox's network rules (HTTP ${response.status})`
  )
}
