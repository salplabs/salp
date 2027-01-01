import type { ServerMessage, Transport } from '@salplabs/pegea-lsp'

/** A transport for the editors that also carries requests the app makes by itself. */
export type LspRequestConnection = Transport & {
  /** Hands over the answer to one request, and to nobody else. Returns a function to stop waiting. */
  expectAnswer(id: string, handler: (message: ServerMessage) => void): () => void
  ready: Promise<void>
}

const TIMEOUT_MS = 30_000
let lastRequest = 0

const aborted = () => new DOMException('The request was aborted.', 'AbortError')

/** Asks the server something once, outside of any editor. */
export async function oneShotRequest<T>(
  connection: LspRequestConnection,
  method: string,
  params: Record<string, unknown>,
  parse: (result: unknown) => T,
  signal?: AbortSignal
): Promise<T> {
  if (signal?.aborted) throw aborted()
  const { promise, resolve, reject } = Promise.withResolvers<ServerMessage>()
  let stop: (() => void) | undefined
  const abort = () => reject(aborted())
  // Also while the connection is still getting ready.
  signal?.addEventListener('abort', abort, { once: true })
  let timer: ReturnType<typeof setTimeout> | undefined
  // Editors number their requests, so a name is always different from theirs.
  const id = `ide-${++lastRequest}`
  let isAnswered = false
  try {
    await Promise.race([connection.ready, promise])
    if (signal?.aborted) throw aborted()
    stop = connection.expectAnswer(id, resolve)
    timer = setTimeout(() => reject(new Error(`${method} timed out`)), TIMEOUT_MS)
    const { uri } = (params.textDocument ?? {}) as { uri?: string }
    connection.send(JSON.stringify({ jsonrpc: '2.0', id, method, params }), { method, id, uri })
    const { result, error } = await promise
    isAnswered = true
    if (error) throw new Error(error.message ?? `${method} failed`)
    return parse(result)
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener('abort', abort)
    stop?.()
    // The server does not have to finish what nobody waits for.
    if (stop && !isAnswered) {
      const cancel = '$/cancelRequest'
      connection.send(JSON.stringify({ jsonrpc: '2.0', method: cancel, params: { id } }), {
        method: cancel,
        id
      })
    }
  }
}
