import { inspect } from "node:util"
import { describe, expect, it, vi } from "vitest"

import {
  ApiError,
  ConnectionError,
  Crablet,
  SnapshotFailedError,
} from "../src/index.ts"
import { VERSION } from "../src/version.ts"
import packageJson from "../package.json" with { type: "json" }
import { failure, hangUp, json, serve } from "./server.ts"

const sandbox = { id: "sbx_1", status: "running" }

describe("requests", () => {
  it("sends the key and who is asking", async () => {
    const { crablet, requests } = await serve([json(200, sandbox)], {
      userAgent: "crablet-cli/1.2.3",
      headers: { "X-Extra": "yes" },
    })
    await crablet.sandboxes.get("sbx_1")
    expect(requests[0]).toMatchObject({
      url: "/v1/sandboxes/sbx_1",
      headers: {
        authorization: "Bearer crb_test",
        "user-agent": `crablet-cli/1.2.3 crablet-sdk-js/${VERSION}`,
        "x-extra": "yes",
      },
    })
    expect(VERSION).toBe(packageJson.version)
  })

  it("can't be sent elsewhere by an odd ID", async () => {
    const { crablet, requests } = await serve([json(200, sandbox)])
    await crablet.sandbox("../usage?x=").get()
    expect(requests[0]!.url).toBe("/v1/sandboxes/..%2Fusage%3Fx%3D")
  })

  it("reads the key and address from the environment, and wants a key", async () => {
    vi.stubEnv("CRABLET_API_KEY", "")
    expect(() => new Crablet()).toThrow("CRABLET_API_KEY")
    vi.stubEnv("CRABLET_API_KEY", "crb_env")
    vi.stubEnv("CRABLET_API_URL", "https://api.test/")
    const fetch = vi.fn(async () => Response.json(sandbox))
    await new Crablet({ fetch }).sandboxes.get("sbx_1")
    expect(fetch).toHaveBeenCalledWith(
      "https://api.test/v1/sandboxes/sbx_1",
      expect.objectContaining({
        headers: expect.objectContaining({ Authorization: "Bearer crb_env" }),
      })
    )
    vi.unstubAllEnvs()
  })

  it("never shows the key when printed", async () => {
    const { crablet } = await serve([json(200, sandbox)])
    const shown = [
      crablet,
      await crablet.sandboxes.get("sbx_1"),
      crablet.sandbox("sbx_1").command("exec_1"),
    ]
    expect(inspect(shown, { depth: null, showHidden: true })).not.toContain(
      "crb_test"
    )
    expect(JSON.stringify(shown)).not.toContain("crb_test")
  })
})

describe("retries", () => {
  it("repeats what is safe to repeat", async () => {
    const { crablet, requests } = await serve([
      hangUp,
      failure(502, "provider_error"),
      json(200, sandbox),
    ])
    expect((await crablet.sandboxes.get("sbx_1")).id).toBe("sbx_1")
    expect(requests).toHaveLength(3)
  })

  it("gives up after maxRetries", async () => {
    const { crablet, requests } = await serve(
      [failure(500, "internal_error"), failure(500, "internal_error")],
      { maxRetries: 1 }
    )
    await expect(crablet.usage()).rejects.toMatchObject({ status: 500 })
    expect(requests).toHaveLength(2)
  })

  it.each([
    ["create", (c: Crablet) => c.sandboxes.create()],
    ["start", (c: Crablet) => c.sandbox("sbx_1").start("ls")],
    ["snapshot", (c: Crablet) => c.sandbox("sbx_1").snapshot()],
  ])("never repeats %s", async (_, call) => {
    const { crablet, requests } = await serve([hangUp, hangUp])
    await expect(call(crablet)).rejects.toBeInstanceOf(ConnectionError)
    expect(requests).toHaveLength(1)
  })

  it("repeats an upload of bytes, but not of a stream", async () => {
    const { crablet, requests } = await serve([
      hangUp,
      json(200, { path: "/a", size: 1 }),
      hangUp,
    ])
    const { files } = crablet.sandbox("sbx_1")
    await files.write("/a", "x")
    expect(requests).toHaveLength(2)
    await expect(
      files.write("/a", new Blob(["x"]).stream())
    ).rejects.toBeInstanceOf(ConnectionError)
    expect(requests).toHaveLength(3)
  })

  it("waits as long as Retry-After says", async () => {
    const { crablet } = await serve([
      (_, response) =>
        void response.writeHead(503, { "Retry-After": "1" }).end("busy"),
      json(200, sandbox),
    ])
    const start = Date.now()
    await crablet.sandboxes.get("sbx_1")
    expect(Date.now() - start).toBeGreaterThanOrEqual(990)
  })

  it("explains an answer that isn't the API's", async () => {
    const { crablet } = await serve([
      (_, response) => void response.writeHead(403).end("<html>"),
    ])
    const error = await crablet.usage().catch((e) => e)
    expect(error).toBeInstanceOf(ApiError)
    expect(error).toMatchObject({ status: 403, code: null })
  })

  it("stops at once when aborted", async () => {
    const { crablet } = await serve([hangUp], { maxRetries: 9 })
    const controller = new AbortController()
    const reason = new Error("changed my mind")
    setTimeout(() => controller.abort(reason), 50)
    await expect(crablet.usage({ signal: controller.signal })).rejects.toBe(
      reason
    )
  })
})

describe("snapshots of Docker images", () => {
  it("are asked for, and waited for", async () => {
    const { crablet, requests } = await serve([
      json(202, { id: "snap_1", status: "building" }),
      json(200, { id: "snap_1", status: "building" }),
      json(200, { id: "snap_1", status: "ready" }),
      json(200, { id: "snap_2", status: "failed", failure: "No such image" }),
    ])
    const { id } = await crablet.snapshots.createFromImage("acme/app")
    const ready = await crablet.snapshots.waitUntilReady(id)
    expect(ready.status).toBe("ready")
    await expect(crablet.snapshots.waitUntilReady("snap_2")).rejects.toThrow(
      new SnapshotFailedError("snap_2", "No such image")
    )
    expect(requests.map((r) => `${r.method} ${r.url}`)).toEqual([
      "POST /v1/snapshots",
      "GET /v1/snapshots/snap_1",
      "GET /v1/snapshots/snap_1",
      "GET /v1/snapshots/snap_2",
    ])
  })
})
