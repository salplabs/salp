type Fields<T> = {
  [K in keyof T]: T[K] extends (...args: never[]) => unknown ? () => T[K] : T[K] | (() => T[K])
}

/**
 * State that is read and not copied: each function becomes a getter, so a reader follows only the
 * fields it uses. Values that aren't functions stay as they are.
 */
export function live<T extends object>(fields: Fields<T>): T {
  for (const key in fields) {
    const get = fields[key]
    if (typeof get === 'function')
      Object.defineProperty(fields, key, { get: get as () => unknown, enumerable: true })
  }
  return fields as unknown as T
}
