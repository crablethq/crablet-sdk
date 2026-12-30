// Questions to the person at the terminal. They go to stderr, like everything
// that isn't a result.

import { createInterface } from "node:readline/promises"

import { CliError } from "./errors.ts"
import { warn } from "./output.ts"

const canceled = () => new CliError("Canceled")

/** Whether there is a person to ask. */
export const canAsk = () =>
  Boolean(process.stdin.isTTY && process.stdout.isTTY && process.stderr.isTTY)

/** Reads a line. */
export async function ask(question: string): Promise<string> {
  const { stdin, stderr } = process
  const lines = createInterface({ input: stdin, output: stderr })
  const stop = new AbortController()
  // Ctrl-C and Ctrl-D. Otherwise the question would never be answered.
  lines.once("SIGINT", () => stop.abort())
  lines.once("close", () => stop.abort())
  try {
    return (await lines.question(question, { signal: stop.signal })).trim()
  } catch (error) {
    if (!stop.signal.aborted) throw error
    stderr.write("\n")
    throw canceled()
  } finally {
    lines.close()
  }
}

/** Reads a line without showing it. */
export async function askHidden(question: string): Promise<string> {
  const { stdin, stderr } = process
  stderr.write(question)
  stdin.setRawMode(true)
  let onData: (chunk: Buffer) => void = () => {}
  try {
    const typed = await new Promise<string>((resolve, reject) => {
      let line = Buffer.alloc(0)
      onData = (chunk) => {
        for (const byte of chunk) {
          if (byte === 0x0d || byte === 0x0a) return resolve(line.toString())
          if (byte === 0x03 || byte === 0x04) return reject(canceled())
          if (byte === 0x7f || byte === 0x08) line = line.subarray(0, -1)
          else line = Buffer.concat([line, Buffer.of(byte)])
        }
      }
      stdin.on("data", onData)
      // The question before may have paused it.
      stdin.resume()
    })
    // Some terminals wrap what is pasted in codes of their own.
    return typed.replace(/\x1b\[20[01]~/g, "").trim()
  } finally {
    stdin.off("data", onData)
    stdin.setRawMode(false)
    stdin.pause()
    stderr.write("\n")
  }
}

/** Asks for one of the answers, and gives its key. Enter takes the first. */
export async function choose<Key extends string>(
  question: string,
  answers: [key: Key, text: string][]
): Promise<Key> {
  warn(`\n${question}\n`)
  answers.forEach(([, text], i) => warn(`  ${i + 1}. ${text}`))
  for (;;) {
    const typed = await ask(`\nYour choice (1-${answers.length}) [1]: `)
    const answer = answers[Number(typed || 1) - 1]
    if (answer) return answer[0]
  }
}
