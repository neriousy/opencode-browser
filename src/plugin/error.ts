export class OperationError extends Error {
  readonly _tag = "BrowserPlugin.OperationError"
  readonly operation: string
  override readonly cause: unknown

  constructor(input: { readonly operation: string; readonly cause: unknown }) {
    super(`${input.operation} failed: ${errorMessage(input.cause)}`, { cause: input.cause })
    this.name = "OperationError"
    this.operation = input.operation
    this.cause = input.cause
  }
}

export class RecoveryCancelledError extends Error {
  readonly _tag = "BrowserPlugin.RecoveryCancelledError"

  constructor() {
    super("Browser recovery was cancelled")
    this.name = "RecoveryCancelledError"
  }
}

export class RecoveryError extends Error {
  readonly _tag = "BrowserPlugin.RecoveryError"
  readonly attempts: number
  override readonly cause: unknown

  constructor(input: { readonly attempts: number; readonly cause: unknown }) {
    super(`Failed to recover the browser after ${input.attempts} attempts: ${errorMessage(input.cause)}`, {
      cause: input.cause,
    })
    this.name = "RecoveryError"
    this.attempts = input.attempts
    this.cause = input.cause
  }
}

export class DisposedError extends Error {
  readonly _tag = "BrowserPlugin.DisposedError"

  constructor() {
    super("Browser plugin is disposed")
    this.name = "DisposedError"
  }
}

export class UnavailableError extends Error {
  readonly _tag = "BrowserPlugin.UnavailableError"
  override readonly cause: unknown

  constructor(input: { readonly cause?: unknown } = {}) {
    super(`Browser is unavailable: ${errorMessage(input.cause)}`, { cause: input.cause })
    this.name = "UnavailableError"
    this.cause = input.cause
  }
}

export function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : typeof error === "string" ? error : "unknown error"
}
