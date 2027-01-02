// Which sandbox someone means, by its name, its ID or the start of its ID.

import type { Crablet, SandboxInfo, SandboxRef } from "@crablethq/sdk"

import { client } from "./client.ts"
import { CliError } from "./errors.ts"

/** For the help of an argument. */
export const SANDBOX = "its name or ID, or how the ID starts (sbx_7f3a)"

/** The sandboxes that haven't stopped. The API sorts those last. */
export async function liveSandboxes(
  crablet: Crablet,
  labels?: Record<string, string>
): Promise<SandboxInfo[]> {
  const found: SandboxInfo[] = []
  const sorted = crablet.sandboxes.all({ sort: "status", order: "asc", labels })
  for await (const { info } of sorted) {
    if (info.status === "stopped") break
    found.push(info)
  }
  return found
}

/**
 * Finds sandboxes, asking the API at most once. A whole ID is taken as it is,
 * so it costs nothing and can be one that stopped.
 *
 * What starts with `sbx_` is an ID, and anything else a whole name. So a name
 * that is gone never means another sandbox, whose ID happens to start like it.
 */
export function finder(
  crablet: Crablet,
  /** How a name is compared. A host can't have spaces, for example. */
  { normalize = (name: string) => name.trim() } = {}
) {
  let listed: Promise<SandboxInfo[]> | undefined
  return async (text: string): Promise<SandboxRef> => {
    if (/^sbx_[0-9a-f]{24}$/.test(text)) return crablet.sandbox(text)
    const isId = text.startsWith("sbx_")
    // Such as an empty variable in a script.
    if (!text.trim() || text === "sbx_")
      throw new CliError(
        "Say which sandbox",
        "By its name or ID, from crablet list."
      )
    const found = (await (listed ??= liveSandboxes(crablet))).filter((info) =>
      isId
        ? info.id.startsWith(text)
        : normalize(info.name ?? "") === normalize(text)
    )
    const [first] = found
    if (!first)
      throw new CliError(
        isId
          ? `No live sandbox has an ID that starts with ${text}`
          : `No live sandbox has the name "${text}"`,
        "See what is live with crablet list."
      )
    if (found.length > 1)
      throw new CliError(
        isId
          ? `${found.length} sandboxes have an ID that starts with ${text}`
          : `${found.length} sandboxes have the name "${text}"`,
        `Say which one by its ID:\n${found.map(({ id }) => `  ${id}`).join("\n")}`
      )
    return crablet.sandbox(first.id)
  }
}

/** `My app!` as part of a host name: `my-app`. */
export const toHostPart = (name: string): string =>
  name
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, "-")
    .replace(/^-|-$/g, "")

export const findSandbox = async (text: string) => finder(await client())(text)
