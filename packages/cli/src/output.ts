// What the CLI prints. Results go to stdout, so they can be piped; everything
// said about them goes to stderr.

import { once } from "node:events"

/**
 * Waits while the reader is behind, so a big output isn't held in memory. A
 * reader that left is not an error here: main.ts ends what is running.
 */
export async function write(
  stream: NodeJS.WriteStream,
  data: string | Uint8Array
): Promise<void> {
  if (!stream.writable || stream.write(data)) return
  await once(stream, "drain").catch(() => {})
}

export const print = (line: string) => write(process.stdout, `${line}\n`)

export const printJson = (value: unknown) =>
  print(JSON.stringify(value, null, 2))

let isWatched = process.stderr.isTTY

/** An app that shows stderr to a person runs this. */
export function showNotes(): void {
  isWatched = true
}

/** For a person who watches. A script or an agent doesn't get it. */
export function note(line: string): void {
  if (isWatched) process.stderr.write(`${line}\n`)
}

/** For everyone, because they need to know it. */
export function warn(line: string): void {
  process.stderr.write(`${line}\n`)
}

/** Names are free text, so they could hold codes that move the cursor. */
export const plain = (text: string) => text.replace(/\p{Cc}/gu, " ")

/** Columns as wide as their longest cell. */
export function table(header: string[], rows: string[][]): string {
  const lines = [header, ...rows.map((row) => row.map(plain))]
  const widths = header.map((_, i) =>
    Math.max(...lines.map((line) => line[i]?.length ?? 0))
  )
  return lines
    .map((line) =>
      line
        .map((cell, i) => cell.padEnd(widths[i] ?? 0))
        .join("  ")
        .trimEnd()
    )
    .join("\n")
}

/** `name: value` lines. Values that are null are left out. */
export function details(values: Record<string, string | null>): string {
  const entries = Object.entries(values).filter(
    (entry): entry is [string, string] => entry[1] !== null
  )
  const width = Math.max(...entries.map(([name]) => name.length)) + 2
  return entries
    .map(([name, value]) => `${`${name}:`.padEnd(width)}${plain(value)}`)
    .join("\n")
}

/** `45s`, `12m`, `3h`, `29d`: the biggest unit is enough. */
export function span(ms: number): string {
  const seconds = Math.round(ms / 1000)
  if (seconds < 60) return `${seconds}s`
  if (seconds < 3570) return `${Math.round(seconds / 60)}m`
  if (seconds < 84_600) return `${Math.round(seconds / 3600)}h`
  return `${Math.round(seconds / 86_400)}d`
}

/** `5m ago` or `in 5m`. */
export function fromNow(time: string, now = Date.now()): string {
  const ms = new Date(time).getTime() - now
  if (Math.abs(ms) < 1000) return "now"
  return ms > 0 ? `in ${span(ms)}` : `${span(-ms)} ago`
}

/** What becomes of a sandbox that runs, to follow its ID or "It". */
export function ending(info: {
  expiresAt: string | null
  idleTimeoutSeconds: number | null
}): string {
  if (info.expiresAt) {
    const idle = info.idleTimeoutSeconds
    const pause = idle
      ? `pauses after ${span(idle * 1000)} without use and `
      : ""
    return `${pause}is deleted ${fromNow(info.expiresAt)}`
  }
  if (info.idleTimeoutSeconds === 0) return "never pauses when idle"
  return info.idleTimeoutSeconds
    ? `pauses after ${span(info.idleTimeoutSeconds * 1000)} without use`
    : "has no deadline"
}

/** `1.2 GB`. */
export function bytes(count: number): string {
  const units = ["B", "kB", "MB", "GB", "TB"]
  let unit = 0
  while (count >= 1000 && unit < units.length - 1) {
    count /= 1000
    unit++
  }
  return `${unit && count < 100 ? count.toFixed(1) : Math.round(count)} ${units[unit]}`
}
