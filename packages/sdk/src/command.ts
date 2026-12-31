import { CommandLostError, ConnectionError, CrabletError } from "./errors.ts"
import { sleep, type Http, type HttpRequest } from "./http.ts"
import { parseEvents, type ServerSentEvent } from "./sse.ts"
import type {
  CommandInfo,
  CommandResult,
  RequestOptions,
  Signal,
} from "./types.ts"

/** A piece of a command's output, or how the command ended. */
export type CommandEvent =
  | {
      type: "stdout" | "stderr"
      text: string
      /** Pass it as `after` to continue behind this event. */
      id: string
    }
  | {
      type: "end"
      /** `lost`: nobody saw it end, so there is no exit code. */
      status: "exited" | "lost"
      exitCode: number | null
    }

export interface StreamOptions extends RequestOptions {
  /** Start behind this event's ID, instead of at the command's start. */
  after?: string
}

export interface WaitOptions extends RequestOptions {
  /** Called with each piece of standard output as it arrives. */
  onStdout?: (text: string) => void
  /** Called with each piece of standard error as it arrives. */
  onStderr?: (text: string) => void
}

/** The API sends something every 15 seconds, so this much silence is a dead connection. */
const SILENCE_MS = 45_000

/** A request that is answered with a command's events. */
export class Connection {
  /** From open() on. */
  events!: AsyncGenerator<ServerSentEvent>
  readonly #controller = new AbortController()
  #silence: ReturnType<typeof setTimeout> | undefined

  async open(
    http: Http,
    method: string,
    path: string,
    request: HttpRequest
  ): Promise<Response> {
    const { signal } = this.#controller
    const response = await http.send(method, path, {
      ...request,
      signal,
      headers: { ...request.headers, Accept: "text/event-stream" },
    })
    if (!response.body) throw new ConnectionError("The stream has no body")
    const heard = () => {
      clearTimeout(this.#silence)
      if (!signal.aborted) this.#silence = setTimeout(this.close, SILENCE_MS)
    }
    heard()
    this.events = parseEvents(response.body, signal, heard)
    return response
  }

  /** Ends the request, or its events. */
  readonly close = (): void => {
    clearTimeout(this.#silence)
    this.#controller.abort()
  }
}

/** A command that runs in a sandbox, whether or not anyone is watching. */
export class Command {
  /** Starts with `exec_`. Get the command back with `sandbox.command(id)`. */
  readonly id: string
  readonly sandboxId: string
  readonly #http: Http
  readonly #path: string
  #opened: Connection | undefined

  /** Use `sandbox.start()` or `sandbox.command()`. */
  constructor(http: Http, sandboxId: string, id: string, opened?: Connection) {
    this.id = id
    this.sandboxId = sandboxId
    this.#http = http
    this.#opened = opened
    this.#path = `/sandboxes/${encodeURIComponent(sandboxId)}/execs/${encodeURIComponent(id)}`
  }

  /** Its status now, and the last 64 KiB of each output stream. */
  get(options: RequestOptions = {}): Promise<CommandInfo> {
    return this.#http.json("GET", this.#path, options)
  }

  /**
   * Its output from the start, also of a command that already ended, and then
   * live until it ends. The last event has the type `end`. A connection that
   * breaks is continued where it was. Leaving the loop doesn't stop the command.
   */
  async *stream(options: StreamOptions = {}): AsyncGenerator<CommandEvent> {
    const { signal } = options
    let after = options.after
    let failures = 0
    for (;;) {
      let cause: unknown
      // The one that started it has its output from the start.
      const opened = after === undefined ? this.#opened : undefined
      this.#opened = undefined
      const connection = opened ?? new Connection()
      signal?.throwIfAborted()
      signal?.addEventListener("abort", connection.close)
      try {
        if (!opened)
          await connection.open(this.#http, "GET", `${this.#path}/stream`, {
            headers: after === undefined ? {} : { "Last-Event-ID": after },
          })
        for await (const { id, event, data } of connection.events) {
          if (event === "end") {
            const { status, exitCode } = JSON.parse(data)
            yield { type: "end", status, exitCode }
            return
          }
          if ((event !== "stdout" && event !== "stderr") || id === undefined)
            continue
          after = id
          failures = 0
          yield { type: event, text: JSON.parse(data).text, id }
        }
      } catch (error) {
        signal?.throwIfAborted()
        // send() already retried what can be.
        if (error instanceof CrabletError) throw error
        cause = error
      } finally {
        signal?.removeEventListener("abort", connection.close)
        connection.close()
      }
      if (failures++ >= this.#http.maxRetries)
        throw new ConnectionError("The command's output was cut off", { cause })
      await sleep(500 * 2 ** (failures - 1), signal)
    }
  }

  /**
   * Waits until it ends, and gives its exit code and all its output. Aborting
   * stops the waiting, not the command.
   */
  async wait(options: WaitOptions = {}): Promise<CommandResult> {
    const output = { stdout: "", stderr: "" }
    for await (const event of this.stream({ signal: options.signal })) {
      if (event.type === "end") {
        if (event.exitCode === null) break
        return { exitCode: event.exitCode, ...output }
      }
      output[event.type] += event.text
      if (event.type === "stdout") options.onStdout?.(event.text)
      else options.onStderr?.(event.text)
    }
    throw new CommandLostError(this.id, output)
  }

  /**
   * Sends a signal, SIGTERM by default, to the command and the processes it
   * started, and waits up to two seconds for it to end. One that handles the
   * signal can still be `running` in the answer; SIGKILL ends it.
   */
  kill(
    signal: Signal = "SIGTERM",
    options: RequestOptions = {}
  ): Promise<CommandInfo> {
    return this.#http.json("POST", `${this.#path}/kill`, {
      ...options,
      json: { signal },
      repeatable: true,
    })
  }
}

/** Ends a command that nobody waits for any more. */
export async function abandon(command: Command): Promise<void> {
  try {
    const { status } = await command.kill("SIGTERM")
    if (status === "running") await command.kill("SIGKILL")
  } catch {
    // It ends with the sandbox. The caller gets the reason they aborted with.
  }
}
