import type { AddressInfo } from "node:net"
import { describe, expect, it, onTestFinished } from "vitest"
import { WebSocketServer, type WebSocket } from "ws"

import { ApiError, Crablet } from "../src/index.ts"
import { failure, json, serve } from "./server.ts"

const publicKey = "ssh-ed25519 AAAA+/="

async function connect(onConnection: (socket: WebSocket, url: string) => void) {
  const server = new WebSocketServer({ port: 0, host: "127.0.0.1" })
  await new Promise((resolve) => server.on("listening", resolve))
  onTestFinished(() => {
    for (const client of server.clients) client.terminate()
    server.close()
  })
  server.on("connection", (socket, { url }) => onConnection(socket, url!))
  const { port } = server.address() as AddressInfo
  const crablet = new Crablet({
    apiKey: "crb_test",
    baseUrl: `http://127.0.0.1:${port}`,
  })
  return crablet.sandbox("sbx_1").connectSsh({ publicKey })
}

describe("ssh", () => {
  it("passes bytes both ways until the server ends it", async () => {
    let asked = ""
    const { readable, writable, closed } = await connect((socket, url) => {
      asked = url
      socket.send(Buffer.from([0, 255]))
      socket.on("message", (data, isBinary) => {
        socket.send(data, { binary: isBinary })
        socket.close(1000, "The connection ended")
      })
    })
    expect(new URL(asked, "http://api").searchParams.get("publicKey")).toBe(
      publicKey
    )
    const writer = writable.getWriter()
    await writer.write(new Uint8Array([1, 2, 3]))
    const received: number[] = []
    for await (const chunk of readable) received.push(...chunk)
    expect(received).toEqual([0, 255, 1, 2, 3])
    expect(await closed).toEqual({ code: 1000, reason: "The connection ended" })
    await expect(writer.write(new Uint8Array([4]))).rejects.toThrow("ended")
  })

  it("disconnects when the client is done", async () => {
    let left = 0
    const { writable, closed } = await connect((socket) =>
      socket.on("close", (code) => (left = code))
    )
    await writable.close()
    expect((await closed).code).toBe(1000)
    await expect.poll(() => left).toBe(1000)
  })

  it("explains why it didn't open", async () => {
    const { crablet } = await serve([
      json(426, {}),
      failure(429, "sandbox_limit_reached"),
    ])
    const error = await crablet
      .sandbox("sbx_1")
      .connectSsh({ publicKey })
      .catch((e) => e)
    expect(error).toBeInstanceOf(ApiError)
    expect(error.code).toBe("sandbox_limit_reached")
  })

  it("doesn't resume a paused sandbox in the background", async () => {
    const { crablet, requests } = await serve([
      json(409, {}),
      json(200, { id: "sbx_1", status: "paused" }),
    ])
    const error = await crablet
      .sandbox("sbx_1")
      .connectSsh({ publicKey, background: true })
      .catch((e) => e)
    expect(error).toMatchObject({ code: "sandbox_not_running", status: 409 })
    expect(requests.map(({ method }) => method)).toEqual(["GET", "GET"])
    expect(requests[0]!.url).toContain("background=true")
  })
})
