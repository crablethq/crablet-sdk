import type { Http } from "./http.ts"
import type { Preview, PreviewAccess, RequestOptions } from "./types.ts"

export interface OpenPreviewOptions extends RequestOptions {
  /**
   * `workspace`: signed-in members of your workspace. `link`: anyone who has
   * the URL. Left out, a new preview is `workspace` and an open one stays as it
   * is.
   */
  access?: PreviewAccess
}

/** The preview URLs of one sandbox. */
export class Previews {
  readonly #http: Http
  readonly #path: string

  /** Use `sandbox.previews`. */
  constructor(http: Http, sandboxId: string) {
    this.#http = http
    this.#path = `/sandboxes/${encodeURIComponent(sandboxId)}/previews`
  }

  /**
   * Gives a port a URL for the browser. The server must listen on 0.0.0.0. A
   * port that is already open keeps its URL.
   */
  open(port: number, options: OpenPreviewOptions = {}): Promise<Preview> {
    const { access, signal } = options
    return this.#http.json("POST", this.#path, {
      signal,
      json: { port, access },
      repeatable: true,
    })
  }

  /** The open previews, lowest port first. */
  async list(options: RequestOptions = {}): Promise<Preview[]> {
    const { previews } = await this.#http.json<{ previews: Preview[] }>(
      "GET",
      this.#path,
      options
    )
    return previews
  }

  /** The URL stops working. Opening the port again makes a new one. */
  async close(port: number, options: RequestOptions = {}): Promise<void> {
    await this.#http.send("DELETE", `${this.#path}/${port}`, options)
  }
}
