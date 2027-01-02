// Sends requests to the API: authentication, errors and retries.

import { ApiError, ConnectionError, CrabletError } from "./errors.ts"
import { VERSION } from "./version.ts"

export interface CrabletOptions {
  /** A workspace API key. Default: the CRABLET_API_KEY environment variable. */
  apiKey?: string
  /** Default: the CRABLET_API_URL environment variable, or production. */
  baseUrl?: string
  /**
   * How often to repeat a request that failed on the way or on the server.
   * Requests that aren't safe to repeat, such as creating a sandbox or running
   * a command, are never repeated. Default: 2.
   */
  maxRetries?: number
  /** Names your program, in front of the SDK's own User-Agent. */
  userAgent?: string
  /** Headers to add to every request. */
  headers?: Record<string, string>
  /** Used instead of the global `fetch`. WebSockets don't use it. */
  fetch?: (url: string, init: RequestInit) => Promise<Response>
}

export interface HttpRequest {
  /** A list is sent as the same name several times. */
  query?: Record<string, string | number | string[] | undefined>
  json?: unknown
  body?: BodyInit
  headers?: Record<string, string>
  signal?: AbortSignal
  /** Whether sending it twice does no harm. Default: true unless it's a POST. */
  repeatable?: boolean
}

/** Node's, Bun's and Deno's WebSocket take headers. A browser's doesn't. */
type HeaderWebSocket = new (
  url: string,
  options: { headers: Record<string, string> }
) => WebSocket

const RETRY_STATUS = new Set([408, 429, 500, 502, 503, 504])
const MAX_RETRY_DELAY_MS = 10_000

function env(name: string): string | undefined {
  const { process } = globalThis as {
    process?: { env?: Record<string, string | undefined> }
  }
  return process?.env?.[name] || undefined
}

/** Resolves after `ms`, or rejects with the signal's reason. */
export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    signal?.throwIfAborted()
    const stop = () => {
      clearTimeout(timer)
      reject(signal!.reason)
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", stop)
      resolve()
    }, ms)
    signal?.addEventListener("abort", stop, { once: true })
  })
}

export class Http {
  readonly maxRetries: number
  readonly #baseUrl: string
  readonly #fetch: NonNullable<CrabletOptions["fetch"]>
  // Private, so printing a client or a sandbox doesn't show the key.
  readonly #headers: Record<string, string>

  constructor(options: CrabletOptions) {
    const apiKey = options.apiKey ?? env("CRABLET_API_KEY")
    if (!apiKey)
      throw new CrabletError(
        "No API key. Pass apiKey, or set CRABLET_API_KEY. Create one at https://crablet.dev/dashboard/api-keys"
      )
    const baseUrl =
      options.baseUrl ?? env("CRABLET_API_URL") ?? "https://api.crablet.dev"
    this.#baseUrl = baseUrl.replace(/\/+$/, "")
    this.maxRetries = options.maxRetries ?? 2
    // Called without a `this`, which Workers' fetch insists on.
    this.#fetch = options.fetch ?? ((url, init) => fetch(url, init))
    this.#headers = {
      ...options.headers,
      Authorization: `Bearer ${apiKey}`,
      "User-Agent": [options.userAgent, `crablet-sdk-js/${VERSION}`]
        .filter(Boolean)
        .join(" "),
    }
  }

  /** Connects a WebSocket that gets binary messages as an ArrayBuffer. */
  openWebSocket(
    path: string,
    query: HttpRequest["query"],
    headers?: Record<string, string>
  ): WebSocket {
    const url = this.#url(path, query).replace(/^http/, "ws")
    const socket = new (WebSocket as unknown as HeaderWebSocket)(url, {
      headers: { ...this.#headers, ...headers },
    })
    socket.binaryType = "arraybuffer"
    return socket
  }

  #url(path: string, query: HttpRequest["query"] = {}): string {
    const params = new URLSearchParams()
    for (const [name, value] of Object.entries(query))
      for (const one of [value ?? []].flat()) params.append(name, String(one))
    return `${this.#baseUrl}/v1${path}${params.size ? `?${params}` : ""}`
  }

  async json<T>(
    method: string,
    path: string,
    request?: HttpRequest
  ): Promise<T> {
    const response = await this.send(method, path, request)
    try {
      return (await response.json()) as T
    } catch (error) {
      request?.signal?.throwIfAborted()
      throw new ConnectionError("The API's answer was cut off", {
        cause: error,
      })
    }
  }

  /** Resolves to a successful response, or throws. */
  async send(
    method: string,
    path: string,
    request: HttpRequest = {}
  ): Promise<Response> {
    const { query, json, signal, repeatable = method !== "POST" } = request
    const headers = { ...this.#headers, ...request.headers }
    let body = request.body
    if (json !== undefined) {
      headers["Content-Type"] = "application/json"
      body = JSON.stringify(json)
    }
    const init: RequestInit & { duplex?: "half" } = {
      method,
      headers,
      body,
      signal,
    }
    // fetch() asks for this when the body is a stream.
    if (body instanceof ReadableStream) init.duplex = "half"

    for (let attempt = 0; ; attempt++) {
      const canRetry = repeatable && attempt < this.maxRetries
      const delay = Math.min(500 * 2 ** attempt, MAX_RETRY_DELAY_MS)
      const jittered = delay * (0.5 + Math.random() / 2)

      let response: Response
      try {
        response = await this.#fetch(this.#url(path, query), init)
      } catch (error) {
        signal?.throwIfAborted()
        if (!canRetry)
          throw new ConnectionError(
            `Could not reach the Crablet API: ${error instanceof Error ? error.message : error}`,
            { cause: error }
          )
        await sleep(jittered, signal)
        continue
      }
      if (response.ok) return response

      const error = await toApiError(response)
      signal?.throwIfAborted()
      // A limit of the workspace doesn't go away by asking again.
      const isLimit = response.status === 429 && error.code !== null
      if (!canRetry || isLimit || !RETRY_STATUS.has(response.status))
        throw error
      const after = Number(response.headers.get("Retry-After")) * 1000
      await sleep(
        after > 0 ? Math.min(after, MAX_RETRY_DELAY_MS) : jittered,
        signal
      )
    }
  }
}

async function toApiError(response: Response): Promise<ApiError> {
  const text = await response.text().catch(() => "")
  try {
    const { code, message } = JSON.parse(text).error
    if (typeof code === "string" && typeof message === "string")
      return new ApiError(response.status, code, message)
  } catch {
    // Not the API's own answer.
  }
  return new ApiError(
    response.status,
    null,
    `The Crablet API answered ${response.status} ${response.statusText}`.trim()
  )
}
