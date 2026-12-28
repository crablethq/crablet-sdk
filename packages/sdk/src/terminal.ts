import { ConnectionError, CrabletError } from "./errors.ts"
import type { Http } from "./http.ts"
import type { RequestOptions, SandboxInfo } from "./types.ts"

export interface TerminalOptions extends RequestOptions {
  /** Its width in characters, 1 to 1000. Default: 80. */
  cols?: number
  /** Its height in lines, 1 to 1000. Default: 24. */
  rows?: number
}

export interface TerminalClosed {
  /** The WebSocket's close code. */
  code: number
  /**
   * - `exited`: the shell ended. Opening the terminal again starts a new one.
   * - `sandbox_stopped`: the sandbox stopped or was paused.
   * - `closed`: you closed it. The shell keeps running.
   * - `disconnected`: the connection broke. Open it again to carry on.
   */
  reason: "exited" | "sandbox_stopped" | "closed" | "disconnected"
}

const PING_MS = 30_000

/** WebSocket.OPEN, which not every runtime's types have on a socket. */
const OPEN = 1

/** Node's, Bun's and Deno's WebSocket take headers. A browser's doesn't. */
type HeaderWebSocket = new (
  url: string,
  options: { headers: Record<string, string> }
) => WebSocket

/**
 * A connection to the sandbox's interactive shell. A sandbox has one shell,
 * which keeps running when you disconnect; everyone connected shares it.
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

    socket.addEventListener("message", ({ data }: MessageEvent) => {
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

  /** Disconnects. The shell keeps running. */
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

export async function openTerminal(
  http: Http,
  sandboxId: string,
  options: TerminalOptions
): Promise<Terminal> {
  const { cols, rows, signal } = options
  signal?.throwIfAborted()
  const path = `/sandboxes/${encodeURIComponent(sandboxId)}`
  const { url, headers } = http.webSocket(`${path}/terminal`, { cols, rows })
  const socket = new (WebSocket as unknown as HeaderWebSocket)(url, { headers })
  socket.binaryType = "arraybuffer"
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
  throw new ConnectionError("The terminal didn't open")
}
