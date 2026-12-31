import { untilAborted } from '@salplabs/task-queue'
import type { LanguageServerConnection, OpenLanguageServerOptions } from './languageServer'
import { openLanguageSession } from './languageSession'
import { createNativeWorkspaceRootUri } from './lspUris'
import { nativeInvoke } from './nativeInvoke'
import { ensureNativeProtocol } from './nativeProtocol'
import type { ServiceClient } from './serviceClient'
import { createDesktopServiceClient } from './tauriServiceTransport'

type PrewarmedSession = {
  path: string
  sessionId: string
  rootUri: string
}

async function claimPrewarmedNativeSession(
  path: string
): Promise<{ sessionId: string; rootUri: string } | undefined> {
  try {
    const matched = await nativeInvoke<PrewarmedSession | null>('take_prewarmed_lsp_session', {
      path
    })
    if (matched && matched.sessionId && matched.rootUri) {
      return { sessionId: matched.sessionId, rootUri: matched.rootUri }
    }
  } catch {
    // Tests or older hosts without prewarming fall through to normal openSession.
  }
  return undefined
}

type Options = OpenLanguageServerOptions & { projectPath: string }

/** Desktop language session: the native service runs it behind `salp_dispatch`. */
export async function openTauriLanguageServer(
  options: Options,
  client?: ServiceClient
): Promise<LanguageServerConnection> {
  options.signal?.throwIfAborted()
  const opening = openSession(options, client)
  try {
    return await untilAborted(opening, options.signal)
  } catch (cause) {
    // The shell can't stop opening a session, so end it when it arrives. Nobody waits for that.
    if (options.signal?.aborted)
      void opening.then(
        connection =>
          connection.dispose().catch(cause => console.error('[salp-lsp] disposal failed', cause)),
        () => {}
      )
    throw cause
  }
}

async function openSession(
  options: Options,
  client: ServiceClient | undefined
): Promise<LanguageServerConnection> {
  const useDefaultClient = !client
  let existingSession: { sessionId: string; rootUri: string } | undefined
  if (useDefaultClient) {
    const [, claimed] = await Promise.all([
      ensureNativeProtocol(['language']),
      claimPrewarmedNativeSession(options.projectPath)
    ])
    existingSession = claimed
    // A claimed session belongs to this opening, which has to dispose it.
    if (!claimed) options.signal?.throwIfAborted()
  }
  const { connection } = await openLanguageSession(client ?? createDesktopServiceClient(), {
    path: options.projectPath,
    rootUri: options.rootUri ?? createNativeWorkspaceRootUri(options.projectPath),
    onConnectionError: options.onConnectionError,
    skipProtocolCheck: useDefaultClient,
    existingSession
  })
  return connection
}
