/** Retain a deliberately bounded public view of a composed controller. */
export function flowFields<T, K extends keyof T>(source: T, names: readonly K[]): Pick<T, K> {
  return Object.fromEntries(names.map(name => [name, source[name]])) as Pick<T, K>
}
