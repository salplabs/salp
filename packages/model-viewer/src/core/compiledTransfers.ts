import type { CompiledBedrockGeometry } from './types'

/** The buffers a compiled geometry's typed arrays own, to transfer instead of copy. */
export function compiledTransfers(compiled: CompiledBedrockGeometry): ArrayBuffer[] {
  const buffers = new Set<ArrayBuffer>()
  const visit = (value: unknown, depth: number) => {
    if (depth > 3 || !value || typeof value !== 'object') return
    if (ArrayBuffer.isView(value)) {
      if (value.buffer instanceof ArrayBuffer) buffers.add(value.buffer)
      return
    }
    if (Array.isArray(value)) return
    for (const child of Object.values(value)) visit(child, depth + 1)
  }
  visit(compiled, 0)
  return [...buffers]
}
