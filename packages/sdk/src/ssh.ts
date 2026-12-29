import { ConnectionError } from "./errors.ts"
import type { Http } from "./http.ts"
import type { RequestOptions, SandboxInfo } from "./types.ts"

export interface SshOptions extends RequestOptions {
  /** Who may log in, such as `ssh-ed25519 AAAA…`: what a `.pub` file holds. */
  publicKey: string
}

/**
 * A connection to an SSH server in the sandbox, for an SSH client to talk
 * through: in OpenSSH, a `ProxyCommand`. Log in as the user `crablet`.
 */
export interface SshConnection {
  /** What the server sends. Ends when the connection does. */
  readonly readable: ReadableStream<Uint8Array>
  /** What the client sends. Close it to disconnect. */
  readonly writable: WritableStream<Uint8Array>
  readonly closed: Promise<SshClosed>
}

export interface SshClosed {
  /**
   * The WebSocket's close code. 1000: the connection ended. 1001: the sandbox
   * paused or stopped. 4000: the sandbox has no SSH server, and `reason` says
   * how to get one.
   */
  code: number
  reason: string
}

export async function connectSsh(
  http: Http,
  sandboxId: string,
  { publicKey, signal }: SshOptions
): Promise<SshConnection> {
  signal?.throwIfAborted()
  const path = `/sandboxes/${encodeURIComponent(sandboxId)}`
  const socket = http.openWebSocket(`${path}/ssh`, { publicKey })

  // Made now, so nothing is missed. It needs no limit: an SSH server sends about
  // 2 MiB per channel until its client has read them.
  let fromServer!: ReadableStreamDefaultController<Uint8Array>
  const readable = new ReadableStream<Uint8Array>({
    start: (controller) => void (fromServer = controller),
    cancel: () => socket.close(),
  })
  let ended = false
  socket.addEventListener("message", ({ data }: MessageEvent) => {
    if (!ended) fromServer.enqueue(new Uint8Array(data as ArrayBuffer))
  })
  const closed = new Promise<SshClosed>((resolve) => {
    const end = (code: number, reason: string) => {
      if (ended) return
      ended = true
      try {
        fromServer.close()
      } catch {
        // The reader canceled it.
      }
      resolve({ code, reason })
    }
    socket.addEventListener("close", ({ code, reason }: CloseEvent) =>
      end(code, reason)
    )
    // Node.js 22.23 sends no close event when it can't connect.
    socket.addEventListener("error", () => end(1006, ""))
  })
  const writable = new WritableStream<Uint8Array>({
    write: (chunk) => {
      if (ended) throw new ConnectionError("The SSH connection ended")
      socket.send(chunk as Uint8Array<ArrayBuffer>)
    },
    close: () => socket.close(1000),
    abort: () => socket.close(1000),
  })

  const abort = () => socket.close()
  signal?.addEventListener("abort", abort)
  const opened = await Promise.race([
    new Promise<true>((resolve) =>
      socket.addEventListener("open", () => resolve(true))
    ),
    closed.then(() => false),
  ])
  signal?.removeEventListener("abort", abort)
  signal?.throwIfAborted()
  if (opened) return { readable, writable, closed }

  // A failed WebSocket doesn't say why. Mostly the sandbox couldn't resume, so
  // the answer to this does.
  await http.json<SandboxInfo>("POST", `${path}/resume`, { signal })
  throw new ConnectionError("The SSH connection didn't open")
}
