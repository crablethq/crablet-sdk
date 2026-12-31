// shell

import { ConnectionError, type SandboxRef, type Terminal } from "@crablethq/sdk"
import type { Command } from "commander"

import { CliError } from "../errors.ts"
import { findSandbox, SANDBOX } from "../find.ts"
import { warn, write } from "../output.ts"
import { quote } from "../parse.ts"

/** Ctrl-], as in telnet: shells and editors rarely use it. */
const LEAVE = 0x1d
/** Failed attempts in a row before giving up. */
const MAX_ATTEMPTS = 6
/** How long a terminal may take to say where its cursor is. */
const ANSWER_MS = 1000
/**
 * Turns off what a program there may have turned on: another screen, arrow and
 * keypad modes, mouse, focus and color reports, bracketed pasting, a hidden
 * cursor or one of another shape, Kitty's keys, a scroll region. Saving the
 * cursor first keeps it in place when there was no other screen.
 */
const RESET =
  "\x1b7\x1b[?1049l\x1b[?1l\x1b>\x1b[?1000l\x1b[?1002l\x1b[?1003l\x1b[?1004l\x1b[?1006l\x1b[?2004l\x1b[?2031l\x1b[?25h\x1b[0 q\x1b[=0u\x1b[0m\x1b7\x1b[r\x1b8"

const size = () => ({
  cols: process.stdout.columns || 80,
  rows: process.stdout.rows || 24,
})

/**
 * The line that the cursor is on, from 1, so that the shell goes on from there.
 * Of a terminal that doesn't say, the first one: that moves nothing.
 */
async function cursorRow(): Promise<number> {
  const { stdin, stdout } = process
  const { isRaw } = stdin
  const isRead = stdin.readableFlowing === true
  let typed = Buffer.alloc(0)
  let row = 1
  // Without it, the answer shows, and waits for Enter.
  stdin.setRawMode(true)
  await new Promise<void>((resolve) => {
    const done = () => {
      clearTimeout(timer)
      stdin.off("data", onData)
      resolve()
    }
    const onData = (data: Buffer) => {
      typed = Buffer.concat([typed, data])
      // eslint-disable-next-line no-control-regex
      const answer = /\x1b\[(\d+);\d+R/.exec(typed.toString("latin1"))
      if (!answer) return
      row = Math.min(Number(answer[1]), size().rows)
      const end = answer.index + answer[0].length
      typed = Buffer.concat([
        typed.subarray(0, answer.index),
        typed.subarray(end),
      ])
      done()
    }
    const timer = setTimeout(done, ANSWER_MS)
    stdin.on("data", onData)
    stdin.resume()
    stdout.write("\x1b[6n")
  })
  stdin.setRawMode(isRaw)
  if (isRead) return row
  stdin.pause()
  // Typed ahead, for the shell.
  if (typed.length) stdin.unshift(typed)
  return row
}

async function shell(id: string) {
  const { stdin, stdout } = process
  if (!stdin.isTTY || !stdout.isTTY)
    throw new CliError(
      "shell needs a terminal",
      `To run a command: crablet exec ${quote(id)} -- <command>`
    )
  const sandbox = await findSandbox(id)
  await openShell(sandbox)
}

/** The person's terminal is the sandbox's shell until they leave it. */
export async function openShell(
  sandbox: SandboxRef,
  /** Typed in it for them at the start. */
  typed = ""
) {
  const { stdin, stdout } = process
  // Before the shell, which goes on below it.
  warn("Connecting. exit ends the shell; Ctrl-] leaves it running.")
  const row = await cursorRow()
  let terminal: Terminal | undefined = await sandbox.openTerminal({
    ...size(),
    row,
  })

  const left = new AbortController()
  const onInput = (data: Buffer) => {
    if (data.length === 1 && data[0] === LEAVE) {
      left.abort()
      terminal?.close()
    } else terminal?.write(data)
  }
  const onResize = () => {
    const { cols, rows } = size()
    terminal?.resize(cols, rows)
  }
  stdin.setRawMode(true)
  stdin.on("data", onInput)
  // A question before may have paused it.
  stdin.resume()
  stdout.on("resize", onResize)
  let ending: string
  try {
    for (;;) {
      for await (const chunk of terminal.output) {
        await write(stdout, chunk)
        if (!typed) continue
        // Before the prompt is there, it would show twice.
        const text = typed
        typed = ""
        setTimeout(() => terminal?.write(text), 300)
      }
      const { reason } = await terminal.closed
      if (reason === "closed") {
        ending = `Left the shell running. Come back with: crablet shell ${sandbox.id}`
        break
      }
      if (reason === "exited") {
        ending = "The shell ended. The sandbox still runs."
        break
      }
      if (reason === "sandbox_stopped") {
        const { status } = await sandbox.get()
        // Otherwise it goes on already, on another machine.
        if (status !== "running" && status !== "resuming") {
          ending = /^paus/.test(status)
            ? `The sandbox paused. To go on: crablet shell ${sandbox.id}`
            : "The sandbox stopped."
          break
        }
      }
      terminal = undefined
      await write(stdout, RESET)
      warn("\r\nThe connection broke. Connecting again…\r")
      terminal = await reconnect(sandbox, left.signal)
      if (!terminal) {
        ending = "Left before it was connected again."
        break
      }
      onResize()
    }
  } finally {
    stdin.setRawMode(false)
    stdin.off("data", onInput)
    stdin.pause()
    stdout.off("resize", onResize)
    stdout.write(RESET)
  }
  warn(`\n${ending}`)
}

/** Nothing when the person left meanwhile. */
async function reconnect(
  sandbox: SandboxRef,
  signal: AbortSignal
): Promise<Terminal | undefined> {
  const row = await cursorRow()
  for (let attempt = 1; ; attempt++) {
    try {
      return await sandbox.openTerminal({ ...size(), row, signal })
    } catch (error) {
      if (signal.aborted) return
      if (!(error instanceof ConnectionError) || attempt >= MAX_ATTEMPTS)
        throw error
    }
    await new Promise<void>((resolve) => {
      const wait = setTimeout(resolve, 500 * 2 ** (attempt - 1))
      signal.addEventListener("abort", () => (clearTimeout(wait), resolve()))
    })
  }
}

export function addShellCommand(program: Command) {
  program
    .command("shell")
    .summary("Open an interactive shell in a sandbox")
    .description(
      "Open an interactive shell in a sandbox.\n\nIt keeps running when you leave with Ctrl-] or lose the connection, and opening it again brings you back to it. exit ends it. Each API key has its own. For port forwarding, or an editor that connects over SSH: crablet ssh."
    )
    .argument("<sandbox>", SANDBOX)
    .action(shell)
}
