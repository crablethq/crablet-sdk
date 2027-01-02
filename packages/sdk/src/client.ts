import { SnapshotFailedError } from "./errors.ts"
import { Http, sleep, type CrabletOptions } from "./http.ts"
import { Sandbox, SandboxRef } from "./sandbox.ts"
import type { CreateSandbox } from "./generated/types.gen.ts"
import type {
  Network,
  RequestOptions,
  SandboxImage,
  SandboxInfo,
  SandboxSize,
  SandboxStatus,
  SandboxUser,
  SnapshotInfo,
  Usage,
} from "./types.ts"

export interface CreateSandboxOptions extends RequestOptions {
  /** What it starts with. Default: `base`. */
  image?: SandboxImage
  /** Start from this snapshot's files instead of an image. */
  snapshotId?: string
  /**
   * The HTTPS address of a Git repository to start with. A command clones it and
   * runs its `.crablet/setup.sh` and `.crablet/start.sh`. Wait for it with
   * `sandbox.command(sandbox.info.repo!.setupExecId).wait()`. Not together with
   * `snapshotId`, and not for the `ci` image.
   */
  repo?: string
  /**
   * `small`, `medium`, `large` or your own vCPU and GiB of memory, such as
   * `2cpu-6g`. Default: `small`, or the snapshot's size, or the smallest one that the
   * repository was set up with.
   */
  size?: SandboxSize
  /**
   * Who runs its commands and owns its files. `ubuntu` has `sudo`, for programs
   * that refuse to run as root. Default: `root`. Not together with `snapshotId`,
   * which keeps the user it was taken with, and not for the `ci` image.
   */
  user?: SandboxUser
  /**
   * How long nobody uses it before it pauses, from 60 to 86400, or 0 to
   * never pause. Using it again resumes it. Default: 600. Not for the `ci` image.
   */
  idleTimeoutSeconds?: number
  /**
   * Deletes it after this long, from 1 to 86400. It doesn't pause before that,
   * unless you also set `idleTimeoutSeconds`.
   */
  timeoutSeconds?: number
  /** For telling sandboxes apart. It doesn't have to be unique. */
  name?: string
  /** Your own names and values, at most 50. `list()` can filter by them. */
  labels?: Record<string, string>
  /**
   * Environment variables of everything that runs in it. Programs in it can
   * read them, so a token for a host is safer in `network.secrets`. The API
   * never returns them. Forks have them, snapshots don't.
   */
  env?: Record<string, string>
  /**
   * Which hosts it can reach, and which secrets are added to its requests on
   * their way out. Left out, it can reach the whole Internet.
   */
  network?: Network
}

export interface PageOptions extends RequestOptions {
  /** From 1. A page has 25 entries. */
  page?: number
}

export interface SandboxFilter {
  /** Only the ones with one of these. */
  status?: SandboxStatus | SandboxStatus[]
  /** Only the ones that have all of these. */
  labels?: Record<string, string>
}

export interface SandboxOrder extends SandboxFilter, RequestOptions {
  /** `ends`: when it stopped or will be deleted. Default: `created`. */
  sort?: "created" | "ends" | "status" | "size"
  /** Default: `desc`. */
  order?: "asc" | "desc"
}

export interface SandboxPage {
  sandboxes: Sandbox[]
  pageSize: number
  /** On all pages. */
  total: number
  /** How many are live now, and how many may be at once. */
  live: number
  liveLimit: number
}

export interface SnapshotPage {
  snapshots: SnapshotInfo[]
  pageSize: number
  /** On all pages. */
  total: number
}

export interface CreateFromImageOptions extends RequestOptions {
  /** For telling snapshots apart. It doesn't have to be unique. */
  name?: string
  /**
   * How to sign in to the registry of a private image. The password can be an
   * access token. Crablet uses it once and doesn't store it.
   */
  registry?: { username: string; password: string }
}

/** Between looks at a snapshot that is being made. */
const POLL_MS = 1000

/** Goes through every page. New entries can move one to the next page. */
async function* everyPage<T extends { id: string }>(
  getPage: (page: number) => Promise<{ items: T[]; pageSize: number }>
): AsyncGenerator<T> {
  const seen = new Set<string>()
  for (let page = 1; ; page++) {
    const { items, pageSize } = await getPage(page)
    for (const item of items) {
      if (seen.has(item.id)) continue
      seen.add(item.id)
      yield item
    }
    if (items.length < pageSize) return
  }
}

export class Sandboxes {
  readonly #http: Http

  /** Use `crablet.sandboxes`. */
  constructor(http: Http) {
    this.#http = http
  }

  /** Starts a sandbox, and resolves when it is running. */
  async create(options: CreateSandboxOptions = {}): Promise<Sandbox> {
    const { signal, ...input } = options
    const json: CreateSandbox =
      input.snapshotId === undefined && input.repo === undefined
        ? {
            ...input,
            image: input.image ?? "base",
            size: input.size ?? "small",
          }
        : input
    return new Sandbox(
      this.#http,
      await this.#http.json("POST", "/sandboxes", { signal, json })
    )
  }

  /** Also finds one that stopped. */
  async get(id: string, options: RequestOptions = {}): Promise<Sandbox> {
    const path = `/sandboxes/${encodeURIComponent(id)}`
    return new Sandbox(this.#http, await this.#http.json("GET", path, options))
  }

  /** One page, the newest first unless you choose otherwise. */
  async list(options: PageOptions & SandboxOrder = {}): Promise<SandboxPage> {
    const { signal, page, sort, order, status, labels = {} } = options
    const label = Object.entries(labels).map(
      ([key, value]) => `${key}=${value}`
    )
    const { sandboxes, ...rest } = await this.#http.json<
      Omit<SandboxPage, "sandboxes"> & { sandboxes: SandboxInfo[] }
    >("GET", "/sandboxes", {
      signal,
      query: { page, sort, order, status, label },
    })
    return {
      ...rest,
      sandboxes: sandboxes.map((info) => new Sandbox(this.#http, info)),
    }
  }

  /**
   * Every sandbox, page by page as you go. Stopped ones are included unless
   * `status` leaves them out.
   */
  all(options: SandboxOrder = {}): AsyncGenerator<Sandbox> {
    return everyPage(async (page) => {
      const { sandboxes, pageSize } = await this.list({ ...options, page })
      return { items: sandboxes, pageSize }
    })
  }
}

export class Snapshots {
  readonly #http: Http

  /** Use `crablet.snapshots`. */
  constructor(http: Http) {
    this.#http = http
  }

  /**
   * Starts to make one from a Docker image that is based on Debian, Ubuntu or
   * Alpine: with its files and environment variables. That takes some seconds to
   * some minutes, so waitUntilReady() comes next. A large sandbox does the work,
   * which counts and costs like any other.
   */
  createFromImage(
    image: string,
    options: CreateFromImageOptions = {}
  ): Promise<SnapshotInfo> {
    const { signal, name, registry } = options
    const json = { fromImage: image, name, registry }
    return this.#http.json("POST", "/snapshots", { signal, json })
  }

  /** Throws SnapshotFailedError if it can't be made. */
  async waitUntilReady(
    id: string,
    options: RequestOptions = {}
  ): Promise<SnapshotInfo> {
    for (;;) {
      const info = await this.get(id, options)
      if (info.status === "ready") return info
      if (info.status === "failed")
        throw new SnapshotFailedError(id, info.failure ?? "It failed")
      await sleep(POLL_MS, options.signal)
    }
  }

  get(id: string, options: RequestOptions = {}): Promise<SnapshotInfo> {
    return this.#http.json(
      "GET",
      `/snapshots/${encodeURIComponent(id)}`,
      options
    )
  }

  /** One page, the newest first. */
  list(options: PageOptions = {}): Promise<SnapshotPage> {
    const { signal, page } = options
    return this.#http.json("GET", "/snapshots", { signal, query: { page } })
  }

  /** Every snapshot, page by page as you go. */
  all(options: RequestOptions = {}): AsyncGenerator<SnapshotInfo> {
    return everyPage(async (page) => {
      const { snapshots, pageSize } = await this.list({ ...options, page })
      return { items: snapshots, pageSize }
    })
  }

  /** Sandboxes that started from it keep running. */
  async delete(id: string, options: RequestOptions = {}): Promise<void> {
    await this.#http.send(
      "DELETE",
      `/snapshots/${encodeURIComponent(id)}`,
      options
    )
  }
}

/** The Crablet API, in the workspace that the API key belongs to. */
export class Crablet {
  readonly sandboxes: Sandboxes
  readonly snapshots: Snapshots
  readonly #http: Http

  constructor(options: CrabletOptions = {}) {
    this.#http = new Http(options)
    this.sandboxes = new Sandboxes(this.#http)
    this.snapshots = new Snapshots(this.#http)
  }

  /** A sandbox whose ID you know, without asking the API about it. */
  sandbox(id: string): SandboxRef {
    return new SandboxRef(this.#http, id)
  }

  /** What the workspace used this calendar month (UTC). */
  usage(options: PageOptions = {}): Promise<Usage> {
    const { signal, page } = options
    return this.#http.json("GET", "/usage", { signal, query: { page } })
  }
}
