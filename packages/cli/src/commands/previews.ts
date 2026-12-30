// preview open, list, close

import type { PreviewAccess, PreviewHost } from "@crablethq/sdk"
import { Option, type Command } from "commander"

import { CliError } from "../errors.ts"
import { findSandbox, SANDBOX } from "../find.ts"
import { note, print, printJson, table, warn } from "../output.ts"

interface Json {
  json?: boolean
}

function parsePort(text: string): number {
  const port = Number(text)
  if (!/^\d+$/.test(text) || port < 1 || port > 65535)
    throw new CliError(`"${text}" isn't a port`)
  return port
}

async function open(
  id: string,
  port: string,
  {
    json,
    ...options
  }: { access?: PreviewAccess; host?: PreviewHost; background?: boolean } & Json
) {
  const number = parsePort(port)
  const { previews } = await findSandbox(id)
  const preview = await previews.open(number, options)
  if (json) return printJson(preview)
  note(
    preview.access === "link"
      ? "Anyone who has the URL can open it."
      : "Members of your workspace can open it, signed in."
  )
  await print(preview.url)
}

async function list(id: string, { json }: Json) {
  const previews = await (await findSandbox(id)).previews.list()
  if (json) return printJson(previews)
  if (!previews.length) return warn("No ports are open.")
  await print(
    table(
      ["PORT", "ACCESS", "URL"],
      previews.map(({ port, access, url }) => [String(port), access, url])
    )
  )
}

async function close(id: string, port: string) {
  const number = parsePort(port)
  await (await findSandbox(id)).previews.close(number)
  warn(`Closed port ${number}`)
}

export function addPreviewCommands(program: Command) {
  const preview = program
    .command("preview")
    .summary("Open a server in a sandbox at a URL")
    .description(
      "Open a server that runs in a sandbox at a URL of its own. The server has to listen on 0.0.0.0, not only on localhost."
    )
    .addHelpText(
      "after",
      `
Examples:
  crablet exec sbx_7f3a -d -- npx vite --host --port 3000
  crablet preview open sbx_7f3a 3000
  crablet preview open sbx_7f3a 3000 --access link
  crablet preview close sbx_7f3a 3000`
    )
  preview
    .command("open")
    .description("Give a port a URL, and print it")
    .argument("<sandbox>", SANDBOX)
    .argument("<port>", "the port the server listens on")
    .addOption(
      new Option(
        "--access <who>",
        "workspace: its members, signed in. link: anyone with the URL (default: workspace)"
      ).choices(["workspace", "link"])
    )
    .addOption(
      new Option(
        "--host <host>",
        "the Host header your server gets. localhost: with its port, for dev servers. public: the URL's own, for servers that check signatures over it (default: localhost)"
      ).choices(["localhost", "public"])
    )
    .option(
      "--background",
      "for an app that stays connected all day: its WebSocket keeps the sandbox from pausing only while something happens in it"
    )
    .option(
      "--no-background",
      "end that: an open WebSocket counts as use again"
    )
    .option("--json", "print JSON")
    .action(open)
  preview
    .command("list")
    .alias("ls")
    .description("List the open ports and their URLs")
    .argument("<sandbox>", SANDBOX)
    .option("--json", "print JSON")
    .action(list)
  preview
    .command("close")
    .description("Make a port's URL stop working")
    .argument("<sandbox>", SANDBOX)
    .argument("<port>", "the port")
    .action(close)
}
