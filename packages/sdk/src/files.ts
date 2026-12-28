import { ConnectionError } from "./errors.ts"
import type { Http } from "./http.ts"
import type { RequestOptions } from "./types.ts"

export type FileData =
  | string
  | Uint8Array
  | ArrayBuffer
  | Blob
  | ReadableStream<Uint8Array>
  /** Such as Node's `createReadStream()`. */
  | AsyncIterable<Uint8Array>

function toStream(chunks: AsyncIterable<Uint8Array>) {
  const iterator = chunks[Symbol.asyncIterator]()
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      const { done, value } = await iterator.next()
      if (done) controller.close()
      else controller.enqueue(value)
    },
    async cancel() {
      await iterator.return?.()
    },
  })
}

/** The files of one sandbox. Paths are absolute, such as `/workspace/app.py`. */
export class Files {
  readonly #http: Http
  readonly #path: string

  /** Use `sandbox.files`. */
  constructor(http: Http, sandboxId: string) {
    this.#http = http
    this.#path = `/sandboxes/${encodeURIComponent(sandboxId)}/files`
  }

  /**
   * Writes a file, creating its folder. At most 100 MB. The file changes only
   * once everything arrived. A stream is sent as it comes, without holding it
   * in memory, so it can't be sent again if the connection breaks.
   */
  write(
    path: string,
    data: FileData,
    options: RequestOptions = {}
  ): Promise<{ path: string; size: number }> {
    const isIterable = typeof data === "object" && Symbol.asyncIterator in data
    const body =
      isIterable && !(data instanceof ReadableStream) ? toStream(data) : data
    return this.#http.json("PUT", this.#path, {
      ...options,
      query: { path },
      body: body as BodyInit,
      headers: { "Content-Type": "application/octet-stream" },
      repeatable: !(body instanceof ReadableStream),
    })
  }

  /** The file's bytes. */
  async read(path: string, options: RequestOptions = {}): Promise<Uint8Array> {
    const { stream } = await this.readStream(path, options)
    try {
      return new Uint8Array(await new Response(stream).arrayBuffer())
    } catch (cause) {
      options.signal?.throwIfAborted()
      throw new ConnectionError("The download was cut off", { cause })
    }
  }

  /** The file as UTF-8 text. */
  async readText(path: string, options: RequestOptions = {}): Promise<string> {
    return new TextDecoder().decode(await this.read(path, options))
  }

  /** The file as it arrives, for one that is too big for memory. */
  async readStream(
    path: string,
    options: RequestOptions = {}
  ): Promise<{ stream: ReadableStream<Uint8Array>; size: number }> {
    const response = await this.#http.send("GET", this.#path, {
      ...options,
      query: { path },
    })
    return {
      stream: response.body ?? new Blob([]).stream(),
      size: Number(response.headers.get("Content-Length")),
    }
  }
}
