import { Molang } from '@salplabs/molang'

// Count two bytes per UTF-16 code unit, including surrogate pairs. Both the
// source keys and the number of retained success/error results stay bounded.
const MAX_ENTRIES = 256
const MAX_SOURCE_BYTES = 64 * 1024

// Shared stateless Molang instance for validation misses. Calling clearCache()
// after compile() guarantees no compiled program or environment is retained.
const validationMolang = new Molang({}, { useCache: false })

/** Validation always uses a fresh default environment, independent of preview
 * variables, target versions and project data. Retain only its result, never
 * the compiled program or the environment captured by that program. */
export function createParticleMolangValidation() {
  const results = new Map<string, string | null>()
  let sourceBytes = 0

  function error(value: unknown): string | null {
    if (typeof value === 'number') return null
    if (typeof value !== 'string' || !value.trim()) return 'Enter a Molang expression.'
    const cached = results.get(value)
    if (cached !== undefined) return cached

    let result: string | null = null
    try {
      // Keep the compiler's assignability checks as well as parser errors.
      validationMolang.compile(value)
    } catch (cause) {
      result = cause instanceof Error ? cause.message : 'Invalid Molang expression.'
    } finally {
      validationMolang.clearCache()
    }

    const bytes = value.length * 2
    if (bytes <= MAX_SOURCE_BYTES) {
      while (results.size >= MAX_ENTRIES || sourceBytes + bytes > MAX_SOURCE_BYTES) {
        const oldest = results.keys().next().value!
        results.delete(oldest)
        sourceBytes -= oldest.length * 2
      }
      results.set(value, result)
      sourceBytes += bytes
    }
    return result
  }

  function clear() {
    results.clear()
    sourceBytes = 0
  }

  return { error, clear }
}
