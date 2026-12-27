import { detectRuntimeKind } from './runtimeKind'

/**
 * Parse and validate a Bedrock texture set using the shared Rust catalog.
 * The native and browser hosts expose the same serialized document shape.
 */
export async function parseTextureSet(source: string): Promise<unknown> {
  if (detectRuntimeKind() === 'tauri') {
    const { ensureNativeProtocol } = await import('./nativeProtocol')
    await ensureNativeProtocol(['language'])
    const { tauriServiceRequest } = await import('./tauriServiceTransport')
    const result = await tauriServiceRequest({
      domain: 'language',
      request: { type: 'parseTextureSet', source }
    })
    return result.value
  }
  const { parseWebTextureSet } = await import('./webAdapter')
  return parseWebTextureSet(source)
}
