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

/** Desktop language session: the native service runs it behind `salp_dispatch`. */
export async function openTauriLanguageServer(
  options: OpenLanguageServerOptions & { projectPath: string },
  client?: ServiceClient
): Promise<LanguageServerConnection> {
  const useDefaultClient = !client
  let existingSession: { sessionId: string; rootUri: string } | undefined
  if (useDefaultClient) {
    const [, claimed] = await Promise.all([
      ensureNativeProtocol(['language']),
      claimPrewarmedNativeSession(options.projectPath)
    ])
    existingSession = claimed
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
