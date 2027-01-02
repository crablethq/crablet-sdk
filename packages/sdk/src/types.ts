// The API's own objects, under the names the SDK gives them.

import type * as api from "./generated/types.gen.ts"

export type {
  CommandResult,
  DirectoryListing,
  FileInfo,
  Network,
  NetworkRules,
  Preview,
  System,
  Usage,
} from "./generated/types.gen.ts"

/** A sandbox as the API describes it. */
export type SandboxInfo = Omit<api.Sandbox, "size"> & { size: SandboxSize }
export type SandboxStatus = SandboxInfo["status"]
/** A name, or your own numbers, such as `2cpu-6g`. */
export type SandboxSize =
  "small" | "medium" | "large" | `${number}cpu-${number}g`
/** What a sandbox can start with. */
export type SandboxImage = NonNullable<api.CreateSandbox["image"]>
export type SandboxUser = SandboxInfo["user"]

/** A snapshot as the API describes it. */
export type SnapshotInfo = Omit<api.Snapshot, "size"> & { size: SandboxSize }

/** A detached command as the API describes it, with its recent output. */
export type CommandInfo = api.Command
export type CommandStatus = CommandInfo["status"]

export type Process = api.System["processes"][number]
export type ListeningPort = api.System["ports"][number]

export type Signal = "SIGTERM" | "SIGINT" | "SIGKILL"

/** Who can open a preview URL. `private` is only for the dashboard. */
export type PreviewAccess = "workspace" | "link"
/** What a server in a sandbox gets as its `Host` header. */
export type PreviewHost = api.Preview["host"]

/** What went wrong. The API can add codes, so don't rely on a closed list. */
export type ApiErrorCode = api.Error["error"]["code"] | (string & {})

/** Every call takes these. */
export interface RequestOptions {
  /** Cancels the call, for example `AbortSignal.timeout(30_000)`. */
  signal?: AbortSignal
}
