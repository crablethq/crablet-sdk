import type { Http } from "./http.ts"
import type {
  Preview,
  PreviewAccess,
  PreviewHost,
  RequestOptions,
} from "./types.ts"

export interface OpenPreviewOptions extends RequestOptions {
  /**
   * `workspace`: signed-in members of your workspace. `link`: anyone who has
   * the URL. Left out, a new preview is `workspace` and an open one stays as it
   * is.
   */
  access?: PreviewAccess
  /**
   * What your server gets as the `Host` header. `localhost`, with its port, is
   * what dev servers accept. `public` is the URL's own host, for a server that
   * checks signatures over its URL. Left out, a new preview is `localhost` and
   * an open one stays as it is.
   */
  host?: PreviewHost
  /**
   * For an app that stays connected all day. An open WebSocket keeps the sandbox
   * from pausing. With `true` it does so only while something happens in it, not
   * by its heartbeats alone. Left out, a new preview has `false` and an open one
   * stays as it is.
   */
  background?: boolean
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
    const { access, host, background, signal } = options
    return this.#http.json("POST", this.#path, {
      signal,
      json: { port, access, host, background },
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
