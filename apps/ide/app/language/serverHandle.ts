import {
  LanguageServerReleaseError,
  openLanguageServer,
  type LanguageServerConnection
} from '@salplabs/ide-runtime/browser'
import { untilAborted } from '@salplabs/task-queue'
import type { IdeLanguageClient } from '~/workbench/lsp/ideLanguageClient'

/**
 * The one language server of the window, also while it opens or ends. The next one opens only after
 * the previous one is gone.
 */
export function createServerHandle() {
  let connection: LanguageServerConnection | null = null
  let client: IdeLanguageClient | null = null
  /** Ends the server that is opening. */
  let opening: AbortController | null = null
  /** What is still ending. Rejects if something could not be released. */
  const releases = new Set<Promise<void>>()

  /** Ends the server, also one that is still opening, and fails only if that failed. */
  async function close() {
    opening?.abort()
    opening = null
    if (client || connection) releases.add(release(client, connection))
    client = null
    connection = null
    const current = [...releases]
    const results = await Promise.allSettled(current)
    for (const release of current) releases.delete(release)
    const failures = results.flatMap(result =>
      result.status === 'rejected' ? [result.reason] : []
    )
    throwFailures(failures, 'Language service disposal failed')
  }

  /**
   * Opens a server and keeps it once `clientModule` has loaded. Until then `close()` ends it, and
   * doesn't wait for a host that never answers.
   */
  async function open(
    options: Omit<Parameters<typeof openLanguageServer>[0], 'signal'>,
    clientModule: Promise<unknown>
  ): Promise<LanguageServerConnection> {
    const current = new AbortController()
    opening = current
    const { signal } = current
    const opened = (async () => {
      const lsp = await openLanguageServer({ ...options, signal })
      try {
        await untilAborted(clientModule, signal)
        signal.throwIfAborted()
      } catch (cause) {
        try {
          await lsp.dispose()
        } catch (releaseCause) {
          throw new LanguageServerReleaseError(
            [cause, releaseCause],
            'Language service connection and disposal failed',
            { cause }
          )
        }
        throw cause
      }
      connection = lsp
      return lsp
    })()
    // An opening that fails otherwise is no concern of the server that replaces it.
    const released = opened.then(
      () => {},
      cause => {
        if (cause instanceof LanguageServerReleaseError) throw cause
      }
    )
    void released.catch(() => undefined)
    releases.add(released)
    try {
      return await opened
    } finally {
      releases.delete(released)
      if (opening === current) opening = null
    }
  }

  return {
    open,
    close,
    /** Makes the client end together with the server. */
    attach(created: IdeLanguageClient) {
      client = created
    },
    clientNow: () => client,
    isOpen: (lsp: LanguageServerConnection) => connection === lsp
  }
}

async function release(
  client: IdeLanguageClient | null,
  connection: LanguageServerConnection | null
) {
  const failures: unknown[] = []
  try {
    client?.disconnect()
  } catch (cause) {
    failures.push(cause)
  }
  try {
    await connection?.dispose()
  } catch (cause) {
    failures.push(cause)
  }
  throwFailures(failures, 'Language client and host disposal failed')
}

function throwFailures(failures: readonly unknown[], message: string) {
  if (failures.length === 1) throw failures[0]
  if (failures.length) throw new AggregateError(failures, message)
}
