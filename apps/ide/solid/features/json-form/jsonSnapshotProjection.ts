import { markRaw } from '@solidjs/signals'

/**
 * Clone immutable JSON presentation nodes once per source-object identity. Native
 * consumers borrow frozen copies; canonical parsed values remain private.
 */
export function createJsonSnapshotProjection() {
  const copies = new WeakMap<object, unknown>()
  function project<T>(value: T): T {
    if (!value || typeof value !== 'object') return value
    const cached = copies.get(value)
    if (cached) return cached as T
    const prototype = Object.getPrototypeOf(value)
    if (!Array.isArray(value) && prototype !== Object.prototype && prototype !== null) {
      return structuredClone(value)
    }
    const copy: Record<string, unknown> | unknown[] = Array.isArray(value)
      ? new Array(value.length)
      : {}
    copies.set(value, copy)
    for (const key of Object.keys(value)) {
      const child = project((value as Record<string, unknown>)[key])
      if (key === '__proto__')
        Object.defineProperty(copy, key, {
          value: child,
          enumerable: true,
          writable: true,
          configurable: true
        })
      else (copy as Record<string, unknown>)[key] = child
    }
    // Solid 2 wraps frozen objects too; raw copies stay leaves in every store they pass through.
    return markRaw(Object.freeze(copy)) as T
  }
  const documents = new WeakMap<object, unknown>()
  function retainDocument<T>(input: T, value: T): T {
    // Iterative freezing bounds the call stack for deeply nested JSON values.
    const pending: unknown[] = [value]
    while (pending.length) {
      const node = pending.pop()
      if (!node || typeof node !== 'object' || Object.isFrozen(node)) continue
      markRaw(Object.freeze(node))
      for (const child of Object.values(node))
        if (child !== null && typeof child === 'object') pending.push(child)
    }
    if (input && typeof input === 'object') documents.set(input, value)
    return value
  }
  return Object.assign(project, {
    document<T>(input: T): T {
      if (!input || typeof input !== 'object') return input
      const cached = documents.get(input)
      if (cached) return cached as T
      return retainDocument(input, structuredClone(input))
    },
    ownedDocument<T>(value: T): T {
      // Optimistic edits own their copied paths and borrow frozen branches.
      return retainDocument(value, value)
    },
    invalidateDocument(input: unknown) {
      if (input && typeof input === 'object') documents.delete(input)
    }
  })
}
