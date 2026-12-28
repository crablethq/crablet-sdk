import { ConnectionError } from "./errors.ts"
import type { Http } from "./http.ts"
import type { DirectoryListing, FileInfo, RequestOptions } from "./types.ts"

export type FileData =
  | string
  | Uint8Array
  | ArrayBuffer
  | Blob
  | ReadableStream<Uint8Array>
  /** Such as Node's `createReadStream()`. */
  | AsyncIterable<Uint8Array>

export interface MoveOptions extends RequestOptions {
  /** Replaces what is at the new path. Default: false, so that it fails. */
  overwrite?: boolean
}

export interface DeleteFileOptions extends RequestOptions {
  /** Also a directory that has something in it. Default: false. */
  recursive?: boolean
}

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

  /**
   * What is in a directory, hidden files too, sorted by name. Of more than
   * 10,000 it gives the first ones, and `truncated` is true.
   */
  list(path: string, options: RequestOptions = {}): Promise<DirectoryListing> {
    return this.#http.json("GET", `${this.#path}/list`, {
      ...options,
      query: { path },
    })
  }

  /**
   * What is at a path: its type, size, permissions and when it changed. Throws
   * an `ApiError` with the code `not_found` if there is nothing.
   */
  info(path: string, options: RequestOptions = {}): Promise<FileInfo> {
    return this.#http.json("GET", `${this.#path}/info`, {
      ...options,
      query: { path },
    })
  }

  /** Creates a directory, and the ones above it. It can be there already. */
  async mkdir(path: string, options: RequestOptions = {}): Promise<void> {
    await this.#http.send("POST", `${this.#path}/directories`, {
      ...options,
      json: { path },
      repeatable: true,
    })
  }

  /**
   * Moves or renames a file or a directory. `to` is its new path, whose
   * directory is created. If something is there already, this throws an
   * `ApiError` with the code `file_exists`, unless you pass `overwrite`.
   */
  async move(
    from: string,
    to: string,
    options: MoveOptions = {}
  ): Promise<void> {
    const { overwrite, signal } = options
    await this.#http.send("POST", `${this.#path}/move`, {
      signal,
      json: { from, to, overwrite },
    })
  }

  /**
   * Deletes a file or an empty directory. With `recursive`, it deletes a
   * directory and everything in it.
   */
  async delete(path: string, options: DeleteFileOptions = {}): Promise<void> {
    const { recursive, signal } = options
    await this.#http.send("DELETE", this.#path, {
      signal,
      query: { path, recursive: recursive ? "true" : undefined },
    })
  }
}
