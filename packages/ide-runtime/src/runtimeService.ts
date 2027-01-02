import type { Request, LanguageRequest, ProjectRequest } from '@salplabs/protocol'
import type { ResponseFor, ServiceClient } from './serviceClient'
import { detectRuntimeKind } from './runtimeKind'

type StatelessRequest =
  | Extract<Request, { domain: 'extension' | 'knowledge' | 'storage' | 'vanilla' }>
  | { domain: 'project'; request: Extract<ProjectRequest, { type: 'parseConfig' }> }
  | {
      domain: 'language'
      request:
        | Exclude<LanguageRequest, { type: 'openSession' } | { sessionId?: string | null }>
        | (Extract<LanguageRequest, { type: 'query' }> & { sessionId: null })
    }

/** A browser can reuse the active LSP worker for calls without a retained session. */
export async function statelessRequest<K extends StatelessRequest>(
  request: K,
  signal?: AbortSignal
): Promise<ResponseFor<K>> {
  if (detectRuntimeKind() === 'tauri') {
    const { tauriServiceRequest } = await import('./tauriServiceTransport')
    return tauriServiceRequest(request, signal)
  }
  const { statelessLanguageService } = await import('./languageOps')
  return statelessLanguageService().request(request, signal)
}

/** Structure sessions stay on the worker that opened them, even if the LSP restarts. */
export async function worldService(): Promise<
  Pick<ServiceClient, 'request'> & { isClosed?: () => boolean }
> {
  if (detectRuntimeKind() === 'tauri') {
    const { tauriServiceRequest } = await import('./tauriServiceTransport')
    return { request: tauriServiceRequest }
  }
  const { languageService } = await import('./languageOps')
  return languageService()
}
