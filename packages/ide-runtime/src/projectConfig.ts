import { detectRuntimeKind } from './runtimeKind'
import { servicePayload } from './serviceClient'
import type { IdeProjectConfigSnapshot } from '@salpland/protocol'
export type { IdeProjectConfigSnapshot } from '@salpland/protocol'

/** Soft config parsing stays authoritative in Rust for both hosts. */
export async function parseIdeProjectConfig(source: string): Promise<IdeProjectConfigSnapshot> {
  if (detectRuntimeKind() === 'tauri') {
    const { ensureNativeProtocol } = await import('./nativeProtocol')
    await ensureNativeProtocol(['build'])
    const { tauriServiceRequest } = await import('./tauriServiceTransport')
    const result = await tauriServiceRequest({
      domain: 'project',
      request: { type: 'parseConfig', source }
    })
    return servicePayload(result)
  }
  const { languageParseIdeProjectConfig } = await import('./languageOps')
  return languageParseIdeProjectConfig(source)
}
