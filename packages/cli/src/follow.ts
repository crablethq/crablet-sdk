// Runs commands with their output live, and passes on Ctrl-C.

import { constants } from "node:os"

import type { Command, CommandEvent, SandboxRef } from "@crablethq/sdk"

import { CliError } from "./errors.ts"
import { write } from "./output.ts"

export interface Finished {
  exitCode: number
  /** Empty when the output was printed instead. */
  stdout: string
  stderr: string
}

/** How `follow` hands over the output: printed as it comes, or collected. */
export async function follow(
  sandbox: SandboxRef,
  command: Command,
  { collect = false, signal }: { collect?: boolean; signal?: AbortSignal } = {}
): Promise<Finished> {
  const output = { stdout: "", stderr: "" }
  for await (const event of command.stream({ signal })) {
    if (event.type === "end") return { exitCode: await ended(event), ...output }
    if (collect) output[event.type] += event.text
    else await write(process[event.type], event.text)
  }
  // The stream always ends with an `end` event, or throws.
  throw new CliError("The command's output was cut off")

  async function ended(event: CommandEvent & { type: "end" }) {
    if (event.exitCode !== null) return event.exitCode
    throw await whyLost(sandbox)
  }
}

async function whyLost(sandbox: SandboxRef): Promise<CliError> {
  const { status, stopReason } = await sandbox.get()
  if (stopReason === "expired")
    return new CliError(
      "The sandbox reached its timeout before the command ended",
      "Give it more time with --timeout, up to 24h, or use --idle-timeout, which doesn't cut off a running command."
    )
  return new CliError(
    `The command was cut off, and nobody saw it end. The sandbox is ${status}.`
  )
}

/** SIGPIPE: nobody reads the output any more, as in `crablet run … | head`. */
export type StopSignal = "SIGINT" | "SIGTERM" | "SIGHUP" | "SIGPIPE"

let onStop: ((signal: StopSignal) => void) | undefined

/** From now on, these signals no longer end the process by themselves. */
export function onStopSignal(handler: (signal: StopSignal) => void): void {
  onStop = handler
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const)
    process.on(signal, handler)
}

let readerLeft = false

/**
 * Ends what is running once stdout is closed. Not a listener for SIGPIPE
 * itself, because Node.js then also gets it for sockets.
 */
export function onReaderLeft(): void {
  if (readerLeft) return
  readerLeft = true
  if (onStop) onStop("SIGPIPE")
  else process.exit()
}

/** What a shell reports for a program that a signal ended. */
export const signalExitCode = (signal: StopSignal) =>
  128 + constants.signals[signal]
