import { assertProtocol } from './protocol'
import type { HostCapability } from '@salplabs/protocol'
import { tauriServiceRequest } from './tauriServiceTransport'

let ready: Promise<unknown> | undefined

/**
 * The packaged app serves this frontend from the binary that also runs the
 * service (`tauri://localhost`, or `http(s)://tauri.localhost` on Windows), so
 * both sides are built from one checkout and speak one protocol. Only a dev
 * server's frontend can meet a different binary.
 */
function servedByNativeShell(): boolean {
  if (typeof location === 'undefined') return false
  return location.protocol === 'tauri:' || location.hostname === 'tauri.localhost'
}

export async function ensureNativeProtocol(
  required: HostCapability[] = ['build', 'search', 'binary-overlays']
): Promise<void> {
  if (servedByNativeShell()) return
  const negotiation = (ready ??= tauriServiceRequest({
    domain: 'project',
    request: { type: 'protocolInfo' }
  }))
  let info: unknown
  try {
    info = await negotiation
  } catch (error) {
    // Retry a failed transport on the next call, while concurrent callers
    // still share the same attempt. Keep successfully received metadata cached.
    if (ready === negotiation) ready = undefined
    throw error
  }
  assertProtocol(info, required)
}
