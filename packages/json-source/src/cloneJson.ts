/**
 * An independent copy of a JSON value, for code that mutates a parsed
 * document. Lazy document views from `@salplabs/protocol`'s `openJsonBuffer`
 * clone themselves without decoding (they answer `CLONE_JSON`); other values
 * are copied deeply. Prefer this to `structuredClone`, which rejects views.
 */
const CLONE_JSON = Symbol.for('salp.cloneJson')

export function cloneJson<T>(value: T): T {
  if (typeof value !== 'object' || value === null) return value
  const clone = (value as Record<symbol, unknown>)[CLONE_JSON]
  if (typeof clone === 'function') return clone() as T
  if (Array.isArray(value)) return value.map(cloneJson) as T
  const out: Record<string, unknown> = {}
  for (const key of Object.keys(value)) {
    const item = cloneJson((value as Record<string, unknown>)[key])
    // `__proto__` stays an own member, as `JSON.parse` creates it.
    if (key === '__proto__')
      Object.defineProperty(out, key, {
        value: item,
        enumerable: true,
        writable: true,
        configurable: true
      })
    else out[key] = item
  }
  return out as T
}
