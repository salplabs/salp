import type { ResponseFor, ServiceTransport } from './serviceClient'
import type { HostCapability, Request } from '@salplabs/protocol'
import { createServiceClient, type ServiceClient } from './serviceClient'
import { nativeInvoke } from './nativeInvoke'
import { decodeResponseFrame, encodeRequestFrame } from './serviceFrames'

/**
 * Desktop transport: every request is one `salp_dispatch` call whose body
 * and reply are raw frames, so neither side builds an intermediate JSON tree
 * and bytes are never base64-encoded.
 */
export function createTauriServiceTransport(): ServiceTransport {
  return {
    invoke: async request =>
      decodeResponseFrame(
        await nativeInvoke<ArrayBuffer>('salp_dispatch', encodeRequestFrame(request))
      )
  }
}

let desktopClient: ServiceClient | undefined

export function createDesktopServiceClient(): ServiceClient {
  desktopClient ??= createServiceClient(createTauriServiceTransport())
  return desktopClient
}

const DOMAIN_CAPABILITY: Partial<Record<Request['domain'], HostCapability>> = {
  debugger: 'debugger',
  contentLog: 'content-log',
  build: 'build',
  language: 'language',
  search: 'search',
  world: 'world',
  knowledge: 'knowledge',
  bds: 'bds',
  vanilla: 'vanilla'
}

/** Typed desktop request; negotiates the protocol and the domain's capability first. */
export async function tauriServiceRequest<K extends Request>(
  req: K,
  signal?: AbortSignal
): Promise<ResponseFor<K>> {
  signal?.throwIfAborted()
  if (!(req.domain === 'project' && req.request.type === 'protocolInfo')) {
    const { ensureNativeProtocol } = await import('./nativeProtocol')
    const capability =
      req.domain === 'project' && req.request.type === 'parseConfig'
        ? 'build'
        : DOMAIN_CAPABILITY[req.domain]
    await ensureNativeProtocol(capability ? [capability] : [])
  }
  return createDesktopServiceClient().request(req, signal)
}
