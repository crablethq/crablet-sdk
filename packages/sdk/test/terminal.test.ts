import type { AddressInfo } from "node:net"
import { describe, expect, it, onTestFinished } from "vitest"
import { WebSocketServer, type WebSocket } from "ws"

import { ApiError, Crablet, CrabletError } from "../src/index.ts"
import { failure, json, serve } from "./server.ts"

async function shell(onConnection: (socket: WebSocket) => void) {
  const server = new WebSocketServer({ port: 0, host: "127.0.0.1" })
  await new Promise((resolve) => server.on("listening", resolve))
  onTestFinished(() => {
    for (const client of server.clients) client.terminate()
    server.close()
  })
  const seen: {
    url?: string
    key?: string
    env?: unknown
    messages: unknown[]
  } = { messages: [] }
  server.on("connection", (socket, request) => {
    seen.url = request.url
    seen.key = request.headers.authorization
    seen.env = request.headers["x-crablet-env"]
    socket.on("message", (data, isBinary) =>
      seen.messages.push(
        isBinary ? { typed: String(data) } : JSON.parse(String(data))
      )
    )
    onConnection(socket)
  })
  const { port } = server.address() as AddressInfo
  const baseUrl = `http://127.0.0.1:${port}`
  return {
    seen,
    sandbox: new Crablet({ apiKey: "crb_test", baseUrl }).sandbox("sbx_1"),
  }
}

describe("the terminal", () => {
  it("types, resizes, and acknowledges only what was read", async () => {
    let socket!: WebSocket
    const { seen, sandbox } = await shell((s) => {
      socket = s
      s.send(Buffer.from("$ "))
      s.send(Buffer.from("🦀"))
    })
    const terminal = await sandbox.openTerminal({ cols: 100, rows: 30 })
    expect(seen.url).toBe("/v1/sandboxes/sbx_1/terminal?cols=100&rows=30")
    expect(seen.key).toBe("Bearer crb_test")

    terminal.write("ls\r")
    terminal.resize(120, 40)
    await expect.poll(() => seen.messages).toHaveLength(2)
    expect(seen.messages).toEqual([
      { typed: "ls\r" },
      { type: "resize", cols: 120, rows: 40 },
    ])

    const reader = terminal.output.getReader()
    expect(new TextDecoder().decode((await reader.read()).value)).toBe("$ ")
    expect((await reader.read()).value).toHaveLength(4)
    await expect
      .poll(() => seen.messages.slice(2))
      .toEqual([
        { type: "ack", bytes: 2 },
        { type: "ack", bytes: 4 },
      ])

    // What was printed before the end still comes.
    socket.send(Buffer.from("bye"))
    socket.close(1000)
    expect(await terminal.closed).toEqual({ code: 1000, reason: "exited" })
    expect(new TextDecoder().decode((await reader.read()).value)).toBe("bye")
    expect((await reader.read()).done).toBe(true)
  })

  it("goes on from the cursor's line when asked to", async () => {
    const { seen, sandbox } = await shell(() => {})
    const terminal = await sandbox.openTerminal({ cols: 90, rows: 30, row: 7 })
    expect(seen.url).toBe("/v1/sandboxes/sbx_1/terminal?cols=90&rows=30&row=7")
    terminal.close()
  })

  it("opens a shell of its own, and says how it ended", async () => {
    const { seen, sandbox } = await shell((s) => {
      s.send(JSON.stringify({ type: "exit", exitCode: 3 }))
      s.close(1000)
    })
    const env = { GREETING: "你好", EMPTY: "" }
    const terminal = await sandbox.openTerminal({ new: true, cwd: "/a b", env })
    expect(await terminal.closed).toEqual({
      code: 1000,
      reason: "exited",
      exitCode: 3,
    })
    expect((await terminal.output.getReader().read()).done).toBe(true)
    expect(seen.url).toBe("/v1/sandboxes/sbx_1/terminal?new=true&cwd=%2Fa+b")
    const sent = Buffer.from(String(seen.env), "base64").toString()
    expect(JSON.parse(sent)).toEqual(env)
  })

  it.each([
    [1001, "sandbox_stopped"],
    [1008, "disconnected"],
  ])("says why it closed with %i", async (code, reason) => {
    const { sandbox } = await shell((s) => s.close(code))
    const terminal = await sandbox.openTerminal()
    expect(await terminal.closed).toEqual({ code, reason })
  })

  it("can be closed from here", async () => {
    const { sandbox } = await shell(() => {})
    const terminal = await sandbox.openTerminal()
    terminal.close()
    expect((await terminal.closed).reason).toBe("closed")
    terminal.write("too late")
  })

  it("explains why it didn't open", async () => {
    const missing = await serve([
      failure(404, "not_found"),
      failure(404, "not_found"),
    ])
    await expect(
      missing.crablet.sandbox("sbx_1").openTerminal()
    ).rejects.toBeInstanceOf(ApiError)

    const stopped = await serve([
      failure(409, "sandbox_not_running"),
      json(200, { status: "stopped", managedBy: null }),
    ])
    const error = await stopped.crablet
      .sandbox("sbx_1")
      .openTerminal()
      .catch((e) => e)
    expect(error).toBeInstanceOf(CrabletError)
    expect(error.message).toBe("Sandbox sbx_1 is stopped")
  })

  it("stops opening when aborted", async () => {
    const { crablet } = await serve([() => {}])
    const signal = AbortSignal.timeout(50)
    await expect(
      crablet.sandbox("sbx_1").openTerminal({ signal })
    ).rejects.toMatchObject({ name: "TimeoutError" })
  })
})
