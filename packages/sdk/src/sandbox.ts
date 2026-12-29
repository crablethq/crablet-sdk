import { Command, abandon, type WaitOptions } from "./command.ts"
import { CrabletError } from "./errors.ts"
import { Files } from "./files.ts"
import { sleep, type Http } from "./http.ts"
import { Previews } from "./previews.ts"
import { connectSsh, type SshConnection, type SshOptions } from "./ssh.ts"
import {
  openTerminal,
  type Terminal,
  type TerminalOptions,
} from "./terminal.ts"
import type {
  CommandResult,
  RequestOptions,
  SandboxInfo,
  SandboxStatus,
  Signal,
  SnapshotInfo,
  System,
} from "./types.ts"

export interface StartOptions extends RequestOptions {
  /** An absolute path that exists. Default: `/workspace`. */
  cwd?: string
  /** Environment variables for this command. */
  env?: Record<string, string>
}

export interface RunOptions extends StartOptions, WaitOptions {
  /**
   * Stops the command too, for example `AbortSignal.timeout(60_000)` for one
   * that may take a minute.
   */
  signal?: AbortSignal
}

export interface SnapshotOptions extends RequestOptions {
  /** For telling snapshots apart. */
  name?: string
}

export interface ResumeOptions extends RequestOptions {
  /**
   * How long nobody uses it before it pauses, from 60 to 3600. Without this
   * and `timeoutSeconds`, it keeps what it had.
   */
  idleTimeoutSeconds?: number
  /** Deletes it this long from now instead, from 1 to 3600. */
  timeoutSeconds?: number
}

const POLL_MS = 1000

/**
 * A sandbox by its ID: everything you can do with one, without asking the API
 * about it first. Make one with `crablet.sandbox(id)`.
 */
export class SandboxRef {
  /** Starts with `sbx_`. */
  readonly id: string
  readonly files: Files
  readonly previews: Previews
  readonly #http: Http
  readonly #path: string

  /** Use `crablet.sandbox()`. */
  constructor(http: Http, id: string) {
    this.id = id
    this.files = new Files(http, id)
    this.previews = new Previews(http, id)
    this.#http = http
    this.#path = `/sandboxes/${encodeURIComponent(id)}`
  }

  /** What the API says about it now. */
  async get(options: RequestOptions = {}): Promise<SandboxInfo> {
    return this.updated(await this.#http.json("GET", this.#path, options))
  }

  /**
   * Runs a command in `bash`, waits for it, and gives its exit code and all its
   * output. A command that fails doesn't throw: check `exitCode`. For output
   * too big for memory, use `start()` and `stream()`.
   */
  async run(command: string, options: RunOptions = {}): Promise<CommandResult> {
    const { signal, cwd, env, onStdout, onStderr } = options
    signal?.throwIfAborted()
    // Not aborted itself: a command that did start has to be stopped.
    const starting = this.start(command, { cwd, env })
    let abort: (() => void) | undefined
    const aborted = new Promise<never>((_, reject) => {
      abort = () => reject(signal!.reason)
      signal?.addEventListener("abort", abort)
    })
    let started: Command
    try {
      started = await Promise.race([starting, aborted])
    } catch (error) {
      if (signal?.aborted) void starting.then(abandon, () => {})
      throw error
    } finally {
      signal?.removeEventListener("abort", abort!)
    }
    try {
      return await started.wait({ signal, onStdout, onStderr })
    } catch (error) {
      if (signal?.aborted) await abandon(started)
      throw error
    }
  }

  /** Starts a command that keeps running, and doesn't wait for it. */
  async start(command: string, options: StartOptions = {}): Promise<Command> {
    const { cwd, env, signal } = options
    const { execId } = await this.#http.json<{ execId: string }>(
      "POST",
      `${this.#path}/exec`,
      { signal, json: { command, cwd, env, detach: true } }
    )
    return this.command(execId)
  }

  /** A command that was started before, by its ID. */
  command(id: string): Command {
    return new Command(this.#http, this.id, id)
  }

  /**
   * Connects to the sandbox's interactive shell. Works in Node.js, Bun and
   * Deno, whose WebSocket can send the API key.
   */
  openTerminal(options: TerminalOptions = {}): Promise<Terminal> {
    return openTerminal(this.#http, this.id, options)
  }

  /**
   * Connects an SSH client to the sandbox. The command line does this for you:
   * `crablet ssh`. Works in Node.js, Bun and Deno, like the terminal.
   */
  connectSsh(options: SshOptions): Promise<SshConnection> {
    return connectSsh(this.#http, this.id, options)
  }

  /**
   * What the machine is doing: CPU, memory, disk, processes and the ports that
   * something listens on. This doesn't count as using the sandbox, so watching
   * one doesn't keep it from pausing. It throws while the sandbox is paused.
   */
  system(options: RequestOptions = {}): Promise<System> {
    return this.#http.json("GET", `${this.#path}/system`, options)
  }

  /**
   * Sends a signal to any process in it, by the `pid` that `system()` gives,
   * and waits up to a second for it to end. For a command that you started,
   * use `command.kill()`, which also reaches what the command started.
   */
  async killProcess(
    pid: number,
    signal: Signal = "SIGTERM",
    options: RequestOptions = {}
  ): Promise<void> {
    await this.#http.send("POST", `${this.#path}/processes/${pid}/kill`, {
      ...options,
      json: { signal },
    })
  }

  /**
   * Saves its files. It keeps running. Start others from them with
   * `crablet.sandboxes.create({ snapshotId })`.
   */
  snapshot(options: SnapshotOptions = {}): Promise<SnapshotInfo> {
    const { name, signal } = options
    return this.#http.json("POST", `${this.#path}/snapshots`, {
      signal,
      json: { name },
    })
  }

  /**
   * Saves its files and stops it, and resolves when it is paused. Its commands
   * end. Using it within 30 days resumes it.
   */
  async pause(options: RequestOptions = {}): Promise<SandboxInfo> {
    const info = await this.#http.json<SandboxInfo>(
      "POST",
      `${this.#path}/pause`,
      { ...options, repeatable: true }
    )
    return this.#settle(info, "pausing", "paused", options)
  }

  /**
   * Starts it again from its files, and resolves when it is running. Using it
   * does this too, so call it to have it ready, or to change its timeout.
   */
  async resume(options: ResumeOptions = {}): Promise<SandboxInfo> {
    const { idleTimeoutSeconds, timeoutSeconds, signal } = options
    const info = await this.#http.json<SandboxInfo>(
      "POST",
      `${this.#path}/resume`,
      {
        signal,
        json: { idleTimeoutSeconds, timeoutSeconds },
        repeatable: true,
      }
    )
    return this.#settle(info, "resuming", "running", options)
  }

  /**
   * Stops it and deletes everything in it. The answer can still be `stopping`;
   * it stops without your help. Deleting it again does no harm.
   */
  async delete(options: RequestOptions = {}): Promise<SandboxInfo> {
    return this.updated(await this.#http.json("DELETE", this.#path, options))
  }

  async #settle(
    info: SandboxInfo,
    during: SandboxStatus,
    after: SandboxStatus,
    { signal }: RequestOptions
  ): Promise<SandboxInfo> {
    while (info.status === during) {
      await sleep(POLL_MS, signal)
      info = await this.get({ signal })
    }
    this.updated(info)
    if (info.status !== after)
      throw new CrabletError(
        `Sandbox ${this.id} is ${info.status} instead of ${after}`
      )
    return info
  }

  /** Lets Sandbox remember what the API said. */
  protected updated(info: SandboxInfo): SandboxInfo {
    return info
  }
}

/**
 * A sandbox, with what the API last said about it. With `await using`, it is
 * deleted at the end of the block.
 */
export class Sandbox extends SandboxRef {
  #info: SandboxInfo

  /** Use `crablet.sandboxes.create()` or `crablet.sandboxes.get()`. */
  constructor(http: Http, info: SandboxInfo) {
    super(http, info.id)
    this.#info = info
  }

  /**
   * As of its creation, or your last `get()`, `pause()`, `resume()` or
   * `delete()`. It doesn't change by itself.
   */
  get info(): SandboxInfo {
    return this.#info
  }

  protected override updated(info: SandboxInfo): SandboxInfo {
    return (this.#info = info)
  }

  async [Symbol.asyncDispose](): Promise<void> {
    await this.delete()
  }
}
