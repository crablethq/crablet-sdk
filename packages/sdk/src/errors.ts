import type { ApiErrorCode } from "./types.ts"

/** The base of every error the SDK throws, except when you abort a call. */
export class CrabletError extends Error {
  override name = "CrabletError"
}

/** The API answered with an error. */
export class ApiError extends CrabletError {
  override name = "ApiError"
  /** The HTTP status. */
  readonly status: number
  /** Null when the answer didn't come from the API, such as a proxy's. */
  readonly code: ApiErrorCode | null

  constructor(status: number, code: ApiErrorCode | null, message: string) {
    super(message)
    this.status = status
    this.code = code
  }
}

/** The API couldn't be reached, or the connection broke. `cause` says why. */
export class ConnectionError extends CrabletError {
  override name = "ConnectionError"
}

/** A snapshot couldn't be made from its Docker image. The message says why. */
export class SnapshotFailedError extends CrabletError {
  override name = "SnapshotFailedError"
  readonly snapshotId: string

  constructor(snapshotId: string, reason: string) {
    super(reason)
    this.snapshotId = snapshotId
  }
}

/**
 * Nobody saw the command end, for example because its sandbox expired or was
 * deleted first, or paused without its memory.
 */
export class CommandLostError extends CrabletError {
  override name = "CommandLostError"
  readonly commandId: string
  /** The output that arrived before. */
  readonly stdout: string
  readonly stderr: string

  constructor(commandId: string, output: { stdout: string; stderr: string }) {
    super(`Command ${commandId} was lost: its sandbox stopped before it ended`)
    this.commandId = commandId
    this.stdout = output.stdout
    this.stderr = output.stderr
  }
}
