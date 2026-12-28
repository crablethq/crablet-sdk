/** A problem to explain in one line, without a stack. */
export class CliError extends Error {
  /** What to do about it, on a line of its own. */
  readonly hint?: string

  constructor(message: string, hint?: string) {
    super(message)
    this.name = "CliError"
    this.hint = hint
  }
}
