// Edits of parsed JSON that Dash's plugins share.

import { matcher } from './glob'

/** Merge objects key by key, append arrays, and otherwise prefer `next`. */
export function deepMerge(base: any, next: any): any {
  if (Array.isArray(base)) return base.concat(Array.isArray(next) ? next : [next])
  if (Array.isArray(next)) return next.concat([base])
  if (typeof next !== 'object') return next
  const merged: Record<string, unknown> = {}
  for (const key in base) {
    merged[key] = next[key] === undefined ? base[key] : deepMerge(base[key], next[key])
  }
  for (const key in next) {
    if (base[key] === undefined) merged[key] = next[key]
  }
  return merged
}

export function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value))
}

/** Replace every defined value at `path`, whose keys may be `*`, `*{regex}` or `**`. */
export function setObjectAt(path: string, root: unknown, set: (value: any) => unknown) {
  const keys = path === '' || path === '/' ? [] : path.split('/')
  const last = keys.pop()
  if (last === undefined) return
  walk(keys, 0, root, current => {
    if (typeof current !== 'object' || current === null) return
    if (last === '*') {
      for (const key in current) current[key] = set(current[key])
    } else if (current[last] !== undefined) {
      current[last] = set(current[last])
    }
  })
}

function walk(keys: string[], at: number, current: any, visit: (value: any) => void) {
  if (current === undefined) return
  if (at === keys.length) return visit(current)
  if (typeof current !== 'object' || current === null) return
  const key = keys[at]!
  if (key === '**') {
    let rest = at + 1
    while (keys[rest] === '*') rest++
    // Collected first: visiting a value may replace what is below it.
    const suffix = keys.slice(rest)
    const paths = simplePaths(suffix, current)
    if (paths) {
      for (const path of paths) walk(path, 0, current, visit)
      return
    }
    for (const path of pathsEndingIn(suffix, current)) {
      walk(path.split('/'), 0, current, visit)
    }
  } else if (key.startsWith('*')) {
    const pattern = key.length > 1 ? /\*\{(.+)\}/.exec(key)?.[1] : undefined
    const filter = pattern === undefined ? undefined : new RegExp(pattern)
    for (const name in current) {
      if (!filter || filter.test(name)) walk(keys, at + 1, current[name], visit)
    }
  } else {
    walk(keys, at + 1, current[key], visit)
  }
}

// For ordinary keys, match suffixes directly on the traversal stack. Keep
// paths, not references: an earlier edit may replace a later match's parent.
function simplePaths(suffix: string[], root: any): string[][] | undefined {
  if (suffix.some(key => key !== '*' && !/^[\w:-][\w:.-]*$/.test(key))) return
  const path: string[] = []
  const found: string[][] = []
  function collect(current: any): boolean {
    for (const name in current) {
      const value = current[name]
      if (typeof value !== 'object') continue
      // The glob matcher interprets slashes as separators and walk replays
      // leading stars as patterns. Defer those cases before applying edits.
      if (!name || name.startsWith('*') || /[\/\n\r\u2028\u2029]/.test(name)) return false
      if (value === null || name.startsWith('.')) continue
      path.push(name)
      const start = path.length - suffix.length
      if (start >= 0 && suffix.every((key, i) => key === '*' || key === path[start + i])) {
        found.push(path.slice())
      }
      if (!collect(value)) return false
      path.pop()
    }
    return true
  }
  return collect(root) ? found : undefined
}

/** Every path below `root` that ends in `keys`, except to plain values, which hold nothing to set. */
function pathsEndingIn(keys: string[], root: any): Set<string> {
  const matches = matcher(['**', ...keys].join('/'))
  const last = keys[keys.length - 1]
  // Few paths end in a name, and only those are worth matching.
  const end = last !== undefined && /^[\w:.-]+$/.test(last) ? last : ''
  const found = new Set<string>()
  const above: string[] = []
  const collect = (current: any) => {
    for (const key in current) {
      const value = current[key]
      if (typeof value !== 'object') continue
      above.push(key)
      if (key.endsWith(end)) {
        const path = above.join('/')
        if (matches(path)) found.add(path)
      }
      collect(value)
      above.pop()
    }
  }
  collect(root)
  return found
}
