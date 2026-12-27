/** A request exceeded the client deadline. */
export class LSPRequestTimeoutError extends Error {
  constructor(readonly method: string) {
    super(`Request timed out: ${method}`)
    this.name = 'LSPRequestTimeoutError'
  }
}

/** A superseded background request was cancelled by the editor. */
export class LSPRequestCancelledError extends Error {
  constructor(readonly method: string) {
    super(`Request cancelled: ${method}`)
    this.name = 'LSPRequestCancelledError'
  }
}

/** Failures expected while cancelling, timing out, or replacing a transport
 * should never become modal editor UI. */
export function isTransientLspError(error: unknown): boolean {
  if (error instanceof LSPRequestTimeoutError || error instanceof LSPRequestCancelledError) {
    return true
  }
  if (typeof error === 'object' && error !== null && 'code' in error) {
    const code = (error as { code?: unknown }).code
    if (code === -32800 || code === -32801) return true
  }
  const message =
    error instanceof Error
      ? error.message
      : typeof error === 'object' && error !== null && 'message' in error
        ? String((error as { message?: unknown }).message)
        : String(error)
  return /(?:request timed out|request cancelled|client not connected|language server (?:disconnected|connection replaced))/i.test(
    message
  )
}
