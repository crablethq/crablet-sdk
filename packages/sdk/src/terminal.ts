import { ConnectionError, CrabletError } from "./errors.ts"
import type { Http } from "./http.ts"
import type { RequestOptions, SandboxInfo } from "./types.ts"

export interface TerminalOptions extends RequestOptions {
  /** Its width in characters, 1 to 1000. Default: 80. */
  cols?: number
  /** Its height in lines, 1 to 1000. Default: 24. */
  rows?: number
  /**
   * For a person's own terminal: the line its cursor is on, from 1. The output
   * then goes on from there, as with `ssh`, and all of it is there to scroll
   * in. Without it, the output draws a whole screen.
   */
  row?: number
  /**
   * Opens a shell of its own, which ends when the connection does, instead of
   * the one that keeps running. Its exit code comes in `closed`.
   */
  new?: boolean
  /** Where a `new` shell starts: an absolute path. Default: `/workspace`. */
  cwd?: string
  /** Environment variables of a `new` shell, at most about 24 KB. */
  env?: Record<string, string>
}

export interface TerminalClosed {
  /** The WebSocket's close code. */
  code: number
  /**
   * - `exited`: the shell ended. Opening the terminal again starts a new one.
   * - `sandbox_stopped`: the sandbox stopped or was paused.
   * - `closed`: you closed it. The shell keeps running, unless it is a `new` one.
   * - `disconnected`: the connection broke. Open it again to carry on.
   */
  reason: "exited" | "sandbox_stopped" | "closed" | "disconnected"
  /** Of a `new` shell that ended. */
  exitCode?: number
}

const PING_MS = 30_000

/** WebSocket.OPEN, which not every runtime's types have on a socket. */
const OPEN = 1

/**
 * A connection to the sandbox's interactive shell. Each API key has one
 * shell in it, which keeps running when you disconnect. One that was opened with
 * `new: true` has its own, which ends with it.
 */
export class Terminal {
  /**
   * What the terminal prints, as raw bytes. Read it: the shell pauses while
   * 1 MiB waits, and the connection closes after 30 seconds of that. It ends
   * when the terminal closes.
   */
  readonly output: ReadableStream<Uint8Array>
  /** Resolves when the connection ends, whatever the reason. */
  readonly closed: Promise<TerminalClosed>
  readonly #socket: WebSocket
  #closing = false

  /** Use `sandbox.openTerminal()`. */
  constructor(socket: WebSocket) {
    this.#socket = socket
    const waiting: Uint8Array[] = []
    let wake = () => {}
    let ended = false
    let exitCode: number | undefined

    socket.addEventListener("message", ({ data }: MessageEvent) => {
      if (typeof data === "string") {
        const message = JSON.parse(data) as { type: string; exitCode?: number }
        if (message.type === "exit") exitCode = message.exitCode
        return
      }
      waiting.push(new Uint8Array(data as ArrayBuffer))
      wake()
    })
    const ping = setInterval(() => this.#control({ type: "ping" }), PING_MS)
    this.closed = new Promise((resolve) => {
      const end = (code: number) => {
        clearInterval(ping)
        ended = true
        wake()
        resolve({
          code,
          reason: this.#closing
            ? "closed"
            : code === 1000
              ? "exited"
              : code === 1001
                ? "sandbox_stopped"
                : "disconnected",
          ...(exitCode !== undefined && { exitCode }),
        })
      }
      socket.addEventListener("close", ({ code }: CloseEvent) => end(code))
      // Node.js 22.23 sends no close event when it can't connect.
      socket.addEventListener("error", () => end(1006))
    })

    this.output = new ReadableStream<Uint8Array>(
      {
        pull: async (controller) => {
          if (!waiting.length && !ended)
            await new Promise<void>((resolve) => (wake = resolve))
          const chunk = waiting.shift()
          if (!chunk) return controller.close()
          controller.enqueue(chunk)
          this.#control({ type: "ack", bytes: chunk.byteLength })
        },
        cancel: () => this.close(),
      },
      // Nothing is taken, or acknowledged, before someone reads it.
      { highWaterMark: 0 }
    )
  }

  /** Types into the shell. Enter is `\r`, and Ctrl-C is `\x03`. */
  write(data: string | Uint8Array): void {
    this.#send(typeof data === "string" ? new TextEncoder().encode(data) : data)
  }

  resize(cols: number, rows: number): void {
    this.#control({ type: "resize", cols, rows })
  }

  /** Disconnects. The shell keeps running, unless it is a `new` one. */
  close(): void {
    this.#closing = true
    this.#socket.close()
  }

  #control(message: object) {
    this.#send(JSON.stringify(message))
  }

  /** Dropped once the connection ended, as `closed` says. */
  #send(data: string | Uint8Array) {
    if (this.#socket.readyState === OPEN)
      this.#socket.send(data as string | Uint8Array<ArrayBuffer>)
  }
}

/** In a header, because addresses end up in logs. */
function envHeader(env: Record<string, string>): Record<string, string> {
  const bytes = new TextEncoder().encode(JSON.stringify(env))
  const text = Array.from(bytes, (byte) => String.fromCharCode(byte)).join("")
  return { "X-Crablet-Env": btoa(text) }
}

export async function openTerminal(
  http: Http,
  sandboxId: string,
  options: TerminalOptions
): Promise<Terminal> {
  const { cols, rows, row, cwd, env, signal } = options
  signal?.throwIfAborted()
  const path = `/sandboxes/${encodeURIComponent(sandboxId)}`
  const socket = http.openWebSocket(
    `${path}/terminal`,
    { cols, rows, row, new: options.new ? "true" : undefined, cwd },
    env && envHeader(env)
  )
  // Made now, so no output is missed.
  const terminal = new Terminal(socket)

  const abort = () => terminal.close()
  signal?.addEventListener("abort", abort)
  const opened = await Promise.race([
    new Promise<true>((resolve) =>
      socket.addEventListener("open", () => resolve(true))
    ),
    terminal.closed.then(() => false),
  ])
  signal?.removeEventListener("abort", abort)
  signal?.throwIfAborted()
  if (opened) return terminal

  // A failed WebSocket doesn't say why, so ask about the sandbox.
  const sandbox = await http.json<SandboxInfo>("GET", path, { signal })
  if (sandbox.managedBy)
    throw new CrabletError(
      `Sandbox ${sandboxId} runs a CI job, so it has no terminal`
    )
  if (sandbox.status !== "running")
    throw new CrabletError(`Sandbox ${sandboxId} is ${sandbox.status}`)
  throw new ConnectionError(
    cwd
      ? `The terminal didn't open. Check that ${cwd} is a folder in the sandbox`
      : "The terminal didn't open"
  )
}
