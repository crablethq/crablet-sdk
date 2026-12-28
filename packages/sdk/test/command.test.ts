import { describe, expect, it } from "vitest"

import { ConnectionError, type CommandEvent } from "../src/index.ts"
import { parseEvents } from "../src/sse.ts"
import { failure, json, serve, type Handler } from "./server.ts"

/** Sends this much of a stream, and then hangs up unless told otherwise. */
const events =
  (text: string, { hangUp = false } = {}): Handler =>
  (request, response) => {
    response.writeHead(200, { "Content-Type": "text/event-stream" })
    response.write(text, () => {
      if (hangUp) request.socket.destroy()
      else response.end()
    })
  }

const out = (id: string, text: string, event = "stdout") =>
  `id: ${id}\nevent: ${event}\ndata: ${JSON.stringify({ text })}\n\n`
const END = `event: end\ndata: {"execId":"exec_1","status":"exited","exitCode":0}\n\n`

describe("following a command", () => {
  it("carries on where the connection broke, without a gap or a repeat", async () => {
    const { crablet, requests } = await serve([
      events(out("2-0", "a\n") + out("4-0", "b\n") + "id: 6-0\nevent: std", {
        hangUp: true,
      }),
      // Ends cleanly, but without an `end` event.
      events(out("6-0", "c\n")),
      failure(502, "provider_error"),
      events(out("6-2", "!\n", "stderr") + END),
    ])
    const command = crablet.sandbox("sbx_1").command("exec_1")
    expect(await command.wait()).toEqual({
      exitCode: 0,
      stdout: "a\nb\nc\n",
      stderr: "!\n",
    })
    expect(requests.map((r) => r.headers["last-event-id"])).toEqual([
      undefined,
      "4-0",
      "6-0",
      "6-0",
    ])
  })

  it("starts behind `after`, and gives the ID to continue from", async () => {
    const { crablet, requests } = await serve([events(out("4-0", "b\n") + END)])
    const seen: CommandEvent[] = []
    const command = crablet.sandbox("sbx_1").command("exec_1")
    for await (const event of command.stream({ after: "2-0" })) seen.push(event)
    expect(requests[0]!.headers["last-event-id"]).toBe("2-0")
    expect(seen).toEqual([
      { type: "stdout", text: "b\n", id: "4-0" },
      { type: "end", status: "exited", exitCode: 0 },
    ])
  })

  it("gives up when the stream keeps breaking without output", async () => {
    const { crablet, requests } = await serve(
      [events(""), events(""), events("")],
      { maxRetries: 1 }
    )
    await expect(
      crablet.sandbox("sbx_1").command("exec_1").wait()
    ).rejects.toBeInstanceOf(ConnectionError)
    expect(requests).toHaveLength(2)
  })

  it("hangs up when the loop ends early", async () => {
    let closed: Promise<unknown> | undefined
    const { crablet } = await serve([
      (_, response) => {
        closed = new Promise((resolve) => response.on("close", resolve))
        response.writeHead(200).write(out("2-0", "a\n"))
      },
    ])
    for await (const _ of crablet.sandbox("sbx_1").command("exec_1").stream())
      break
    await closed
  })

  it("stops a command that started after run() was aborted", async () => {
    const { crablet, requests } = await serve([
      (request, response) =>
        void setTimeout(
          () => json(202, { execId: "exec_1" })(request, response),
          200
        ),
      json(200, { status: "exited" }),
    ])
    const signal = AbortSignal.timeout(50)
    await expect(
      crablet.sandbox("sbx_1").run("sleep 60", { signal })
    ).rejects.toMatchObject({ name: "TimeoutError" })
    await expect
      .poll(() => requests[1]?.url)
      .toBe("/v1/sandboxes/sbx_1/execs/exec_1/kill")
  })
})

describe("parseEvents", () => {
  const parse = async (...chunks: Uint8Array[]) => {
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(chunk)
        controller.close()
      },
    })
    const seen = []
    const { signal } = new AbortController()
    for await (const event of parseEvents(body, signal, () => {}))
      seen.push(event)
    return seen
  }

  it.each(["\n", "\r\n", "\r"])(
    "reads the same whatever the chunks, with %j",
    async (newline) => {
      const bytes = new TextEncoder().encode(
        `: keepalive\n\nid: 1\nevent: stdout\ndata: 🦀\ndata:two\n\ndata: x\n\n: `.replaceAll(
          "\n",
          newline
        )
      )
      const expected = [
        { id: "1", event: "stdout", data: "🦀\ntwo" },
        { id: "1", event: "message", data: "x" },
      ]
      expect(await parse(bytes)).toEqual(expected)
      expect(
        await parse(...Array.from(bytes, (b) => Uint8Array.of(b)))
      ).toEqual(expected)
    }
  )
})
