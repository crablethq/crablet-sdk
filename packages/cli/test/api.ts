// A stand-in for the API: sandboxes share a folder here, and their commands run
// in this computer's bash.

import { spawn, type ChildProcess } from "node:child_process"
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises"
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http"
import type { AddressInfo } from "node:net"
import os from "node:os"
import path from "node:path"
import { buffer } from "node:stream/consumers"
import { onTestFinished } from "vitest"
import { WebSocketServer, type WebSocket } from "ws"

/** A sandbox has GNU tar. On a Mac: brew install gnu-tar */
const GNU_PATH = [
  ...["/opt/homebrew", "/usr/local"].map(
    (prefix) => `${prefix}/opt/gnu-tar/libexec/gnubin`
  ),
  process.env.PATH,
].join(":")

export const API_KEY = "crb_right"
/** What a login in the browser makes. */
export const LOGIN_KEY = "crb_from_login"
const CODE = "BCDF-GHJK"

const SYSTEM = {
  cpu: { count: 2, percent: 12.4 },
  memory: { totalBytes: 4e9, usedBytes: 1.2e9 },
  disk: { totalBytes: 8e9, usedBytes: 5e8 },
  uptimeSeconds: 120,
  processCount: 1,
  processes: [
    {
      pid: 42,
      parentPid: 1,
      user: "root",
      command: "npm start",
      cpuPercent: 24.8,
      memoryBytes: 9e7,
      startedAt: "2026-12-28T08:00:00.000Z",
    },
  ],
  ports: [
    { port: 3000, localOnly: false, pid: 42 },
    { port: 5432, localOnly: true, pid: null },
  ],
}

interface Sandbox {
  id: string
  status: string
  stopReason: string | null
  /** What the create request asked for. */
  input: Record<string, unknown>
}

interface CommandInput {
  command: string
  cwd?: string
  env?: Record<string, string>
}

interface Exec {
  child: ChildProcess
  events: string[]
  end: { status: string; exitCode: number | null } | null
  /** Sends what is new to whoever follows it. */
  changed: () => void
}

export class FakeApi {
  url = ""
  /** The folder that stands for a sandbox's `/`. */
  root = ""
  /** What a pause or a fork keeps. */
  kept: "files" | "memory" = "memory"
  /** How long creating a sandbox takes. */
  createMs = 0
  /** How many can be live. */
  liveLimit = 1000
  /** What it says that is, if something else. */
  reportsLimit: number | null = null
  readonly sandboxes: Sandbox[] = []
  /** The newest first. */
  readonly snapshots: { id: string; name: string | null; status?: string }[] =
    []
  /** What snapshots of Docker images were asked for. */
  readonly imageSnapshots: unknown[] = []
  readonly requests: string[] = []
  /** What `finish` answers in turn, as a status or the login's. */
  loginAnswers: (number | "pending" | "denied" | "approved")[] = []
  /** What a login was started with. */
  login: { device?: string } | null = null
  readonly endedKeys: string[] = []
  readonly commands: CommandInput[] = []
  /** Processes that were stopped by their PID. */
  readonly killed: [pid: string, signal: string][] = []
  /** Every one that was opened. */
  readonly previews: {
    port: number
    access: string
    host: string
    background: boolean
  }[] = []
  /** The query of every SSH connection. */
  readonly sshQueries: URLSearchParams[] = []
  /** What answers an SSH connection. */
  ssh: (socket: WebSocket, publicKey: string | null) => void = () => {}
  /** Sandboxes whose home isn't `/home`, which the others share. */
  readonly homes = new Map<string, string>()
  /** The query of every terminal. */
  readonly terminalQueries: string[] = []
  /** What was typed in terminals. `exit` ends them. */
  typed = ""
  readonly #execs = new Map<string, Exec>()

  async listen() {
    this.root = await mkdtemp(path.join(os.tmpdir(), "crablet-cli-"))
    await mkdir(this.path("/workspace"))
    await mkdir(this.path("/tmp"))
    await mkdir(this.path("/home"))
    const server = createServer((request, response) => {
      this.#answer(request, response).catch((error) => {
        response.writeHead(500).end(String(error))
      })
    })
    const sockets = new WebSocketServer({ noServer: true })
    server.on("upgrade", (request, socket, head) => {
      const url = new URL(request.url!, "http://api")
      this.requests.push(`GET ${url.pathname}`)
      if (url.pathname.endsWith("/terminal")) {
        this.terminalQueries.push(url.search)
        return sockets.handleUpgrade(request, socket, head, (webSocket) => {
          webSocket.send(Buffer.from("$ "))
          webSocket.on("message", (data: Buffer, isBinary: boolean) => {
            if (!isBinary) return
            this.typed += data.toString()
            webSocket.send(data)
            if (this.typed.includes("exit\r")) webSocket.close(1000)
          })
        })
      }
      const id = /^\/v1\/sandboxes\/(\w+)\/ssh$/.exec(url.pathname)?.[1]
      const sandbox = this.sandboxes.find((sandbox) => sandbox.id === id)
      if (!sandbox) return socket.end("HTTP/1.1 404 Not Found\r\n\r\n")
      this.sshQueries.push(url.searchParams)
      if (
        !["running", "paused"].includes(sandbox.status) ||
        (sandbox.status === "paused" && url.searchParams.has("background"))
      )
        return socket.end("HTTP/1.1 409 Conflict\r\n\r\n")
      sockets.handleUpgrade(request, socket, head, (webSocket) =>
        this.ssh(webSocket, url.searchParams.get("publicKey"))
      )
    })
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
    this.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
    onTestFinished(async () => {
      for (const { child } of this.#execs.values()) kill(child, "SIGKILL")
      for (const client of sockets.clients) client.terminate()
      server.closeAllConnections()
      server.close()
      await rm(this.root, { recursive: true })
    })
    return this
  }

  add(input: Record<string, unknown> = {}, status = "running"): Sandbox {
    // Each starts in its own way: sbx_1f, sbx_2f.
    const id = `sbx_${`${this.sandboxes.length + 1}f`.padEnd(24, "0")}`
    const sandbox = { id, status, stopReason: null, input }
    this.sandboxes.push(sandbox)
    return sandbox
  }

  /** Where a sandbox's path is here. */
  path(inSandbox: string) {
    return path.join(this.root, inSandbox)
  }

  expire(sandbox: Sandbox) {
    sandbox.status = "stopped"
    sandbox.stopReason = "expired"
    for (const exec of this.#execs.values()) {
      exec.end = { status: "lost", exitCode: null }
      kill(exec.child, "SIGKILL")
      exec.changed()
    }
  }

  #info({ id, status, stopReason, input }: Sandbox) {
    const createdAt = new Date().toISOString()
    return {
      id,
      name: input.name ?? null,
      image: "base",
      size: "small",
      user: input.user ?? "root",
      status,
      stopReason,
      createdAt,
      labels: input.labels ?? {},
      timeoutSeconds: input.timeoutSeconds ?? null,
      idleTimeoutSeconds:
        input.idleTimeoutSeconds ?? (input.timeoutSeconds ? null : 600),
      expiresAt: input.timeoutSeconds
        ? new Date(Date.now() + Number(input.timeoutSeconds) * 1000)
        : null,
      stoppedAt: status === "stopped" ? createdAt : null,
      managedBy: null,
      snapshotId: null,
      repo: null,
      kept: this.kept,
      network: input.network ?? null,
    }
  }

  async #answer(request: IncomingMessage, response: ServerResponse) {
    const url = new URL(request.url!, "http://api")
    this.requests.push(`${request.method} ${url.pathname}${url.search}`)
    const json = (status: number, body: unknown) =>
      response
        .writeHead(status, { "Content-Type": "application/json" })
        .end(JSON.stringify(body))
    const fail = (status: number, code: string) =>
      json(status, { error: { code, message: code } })

    const body = await buffer(request)
    const input = () => (body.length ? JSON.parse(body.toString()) : {})
    if (url.pathname.startsWith("/auth/cli-login/")) {
      const step = url.pathname.split("/").at(-1)
      if (step === "start") {
        this.login = input()
        return json(200, {
          code: CODE,
          secret: "s3cret",
          url: `${this.url}/cli-login?code=${CODE}`,
          expiresIn: 60,
          interval: 0.02,
        })
      }
      if (step === "end") {
        this.endedKeys.push(input().apiKey)
        return json(200, { success: true })
      }
      if (input().code !== CODE || input().secret !== "s3cret")
        return json(403, { message: "Wrong secret" })
      const answer = this.loginAnswers.shift() ?? 404
      if (typeof answer === "number") return json(answer, { message: "no" })
      return json(200, {
        status: answer,
        ...(answer === "approved" && {
          apiKey: LOGIN_KEY,
          workspace: { id: "org_1", name: "Acme" },
        }),
      })
    }

    const key = request.headers.authorization?.replace("Bearer ", "")
    if (key !== API_KEY && key !== LOGIN_KEY) return fail(401, "unauthorized")
    const [, , kind, id, part, item, action] = url.pathname.split("/")
    if (kind === "snapshots" && request.method === "POST") {
      this.imageSnapshots.push(input())
      return json(202, { id: "snap_image", status: "building" })
    }
    // Ready, or failed if it has this name.
    if (kind === "snapshots" && id)
      return json(200, {
        id,
        status: JSON.stringify(this.imageSnapshots).includes("broken")
          ? "failed"
          : "ready",
        failure: "Docker could not pull it",
      })
    if (kind === "snapshots")
      return json(200, {
        snapshots: this.snapshots.map((snapshot) => ({
          status: "ready",
          ...snapshot,
        })),
        pageSize: 25,
        total: this.snapshots.length,
      })
    if (kind !== "sandboxes") return fail(404, "not_found")

    if (!id) {
      if (request.method === "POST") {
        await new Promise((resolve) => setTimeout(resolve, this.createMs))
        const live = this.sandboxes.filter(({ status }) => status === "running")
        if (live.length >= this.liveLimit)
          return fail(429, "sandbox_limit_reached")
        return json(201, this.#info(this.add(input())))
      }
      const page = Number(url.searchParams.get("page") ?? 1)
      return json(200, {
        sandboxes: this.sandboxes
          .slice((page - 1) * 2, page * 2)
          .map((sandbox) => this.#info(sandbox)),
        pageSize: 2,
        total: this.sandboxes.length,
        live: this.sandboxes.filter(({ status }) => status === "running")
          .length,
        liveLimit: this.reportsLimit ?? this.liveLimit,
      })
    }

    const sandbox = this.sandboxes.find((sandbox) => sandbox.id === id)
    if (!sandbox) return fail(404, "not_found")
    if (!part) {
      if (request.method === "DELETE") {
        sandbox.status = "stopped"
        for (const { child } of this.#execs.values()) kill(child, "SIGKILL")
      }
      if (request.method === "PATCH") {
        if (sandbox.status !== "paused") return fail(409, "sandbox_not_paused")
        Object.assign(sandbox.input, input())
      }
      return json(200, this.#info(sandbox))
    }
    if (part === "fork") {
      const { count = 1, ...rest } = input()
      const copies = Array.from({ length: count }, () =>
        this.add({ ...sandbox.input, ...rest })
      )
      return json(201, { sandboxes: copies.map((copy) => this.#info(copy)) })
    }
    if (part === "pause") {
      sandbox.status = "paused"
      return json(200, this.#info(sandbox))
    }
    if (part === "resume") {
      if (!["running", "paused"].includes(sandbox.status))
        return fail(409, "sandbox_not_paused")
      sandbox.status = "running"
      return json(200, this.#info(sandbox))
    }
    if (part === "exec") return json(202, { execId: this.#start(input(), id) })
    if (part === "previews") {
      const {
        port,
        access = "workspace",
        host = "localhost",
        background = false,
      } = input()
      this.previews.push({ port, access, host, background })
      const url = `https://${port}-preview.example/`
      return json(200, {
        port,
        access,
        ownerId: null,
        host,
        background,
        url,
      })
    }
    if (part === "system") return json(200, SYSTEM)
    if (part === "processes") {
      this.killed.push([item!, input().signal])
      return response.writeHead(204).end()
    }
    if (part === "files") {
      const describe = async (at: string) => {
        const info = await stat(this.path(at)).catch(() => null)
        return (
          info && {
            name: path.basename(at),
            path: at,
            type: info.isDirectory() ? "directory" : "file",
            size: info.isDirectory() ? null : info.size,
            mode: (info.mode & 0o7777).toString(8).padStart(4, "0"),
            modifiedAt: info.mtime,
            linkTarget: null,
          }
        )
      }
      if (item === "directories") {
        await mkdir(this.path(input().path), { recursive: true })
        return response.writeHead(204).end()
      }
      if (item === "move") {
        const { from, to, overwrite } = input()
        if (!overwrite && (await describe(to))) return fail(409, "file_exists")
        await mkdir(path.dirname(this.path(to)), { recursive: true })
        await rename(this.path(from), this.path(to))
        return response.writeHead(204).end()
      }
      const at = url.searchParams.get("path")!
      if (item) {
        const info = await describe(at)
        if (!info) return fail(404, "not_found")
        if (item === "info") return json(200, info)
        if (info.type === "file") return fail(400, "invalid_request")
        const names = (await readdir(this.path(at))).sort()
        const entries = await Promise.all(
          names.map((name) => describe(path.posix.join(at, name)))
        )
        return json(200, { path: at, entries, truncated: false })
      }
      if (request.method === "DELETE") {
        const recursive = url.searchParams.get("recursive") === "true"
        await rm(this.path(at), { recursive })
        return response.writeHead(204).end()
      }
      const file = this.path(url.searchParams.get("path")!)
      if (request.method === "PUT") {
        await mkdir(path.dirname(file), { recursive: true })
        await writeFile(file, body)
        return json(200, { path: file, size: body.length })
      }
      const bytes = await readFile(file).catch(() => null)
      if (!bytes) return fail(404, "not_found")
      return response
        .writeHead(200, { "Content-Length": bytes.length })
        .end(bytes)
    }

    const exec = this.#execs.get(item ?? "")
    if (part !== "execs" || !exec) return fail(404, "not_found")
    if (action === "kill") {
      kill(exec.child, input().signal)
      await new Promise((resolve) => setTimeout(resolve, 50))
    }
    if (action !== "stream")
      return json(200, {
        execId: item,
        ...(exec.end ?? { status: "running", exitCode: null }),
        stdout: "",
        stderr: "",
      })
    response.writeHead(200, { "Content-Type": "text/event-stream" })
    let sent = 0
    exec.changed = () => {
      while (sent < exec.events.length) response.write(exec.events[sent++])
      if (exec.end)
        response.end(`event: end\ndata: ${JSON.stringify(exec.end)}\n\n`)
    }
    exec.changed()
  }

  #start(input: CommandInput, sandboxId: string): string {
    this.commands.push(input)
    // A sandbox's absolute paths are in the folder here.
    const inRoot = (text: string) =>
      text.replaceAll(/\/(?=workspace|tmp\/\.crablet)/g, `${this.root}/`)
    const child = spawn("bash", ["-c", inRoot(input.command)], {
      cwd: inRoot(input.cwd ?? "/workspace"),
      env: {
        ...process.env,
        PATH: GNU_PATH,
        HOME: this.path(this.homes.get(sandboxId) ?? "/home"),
        ...input.env,
      },
      // A process group, so a signal reaches what it started too.
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
    })
    const exec: Exec = { child, events: [], end: null, changed: () => {} }
    for (const name of ["stdout", "stderr"] as const)
      child[name]!.setEncoding("utf8").on("data", (text: string) => {
        const data = JSON.stringify({ text })
        exec.events.push(
          `id: ${exec.events.length}-0\nevent: ${name}\ndata: ${data}\n\n`
        )
        exec.changed()
      })
    child.on("close", (code, signal) => {
      exec.end ??= {
        status: "exited",
        exitCode: signal ? 128 + os.constants.signals[signal] : code,
      }
      exec.changed()
    })
    const id = `exec_${this.#execs.size + 1}`
    this.#execs.set(id, exec)
    return id
  }
}

function kill(child: ChildProcess, signal: NodeJS.Signals) {
  if (child.exitCode !== null || child.signalCode !== null) return
  try {
    process.kill(-child.pid!, signal)
  } catch {
    // It just ended.
  }
}
