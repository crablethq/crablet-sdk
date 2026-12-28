import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http"
import type { AddressInfo } from "node:net"
import { onTestFinished } from "vitest"

import { Crablet, type CrabletOptions } from "../src/index.ts"

export type Handler = (
  request: IncomingMessage,
  response: ServerResponse
) => void

/** An API whose nth request gets the nth handler, and a client for it. */
export async function serve(handlers: Handler[], options: CrabletOptions = {}) {
  const requests: IncomingMessage[] = []
  const server = createServer((request, response) => {
    const handler = handlers[requests.length]
    requests.push(request)
    if (handler) handler(request, response)
    else response.writeHead(418).end()
  })
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  onTestFinished(() => {
    server.closeAllConnections()
    server.close()
  })
  const { port } = server.address() as AddressInfo
  const baseUrl = `http://127.0.0.1:${port}`
  return {
    server,
    requests,
    crablet: new Crablet({ apiKey: "crb_test", baseUrl, ...options }),
  }
}

export const json =
  (status: number, body: unknown, headers: Record<string, string> = {}) =>
  (_: IncomingMessage, response: ServerResponse) =>
    void response
      .writeHead(status, { "Content-Type": "application/json", ...headers })
      .end(JSON.stringify(body))

export const failure = (status: number, code: string) =>
  json(status, { error: { code, message: code } })

/** Hangs up without an answer. */
export const hangUp: Handler = (request) => void request.socket.destroy()
