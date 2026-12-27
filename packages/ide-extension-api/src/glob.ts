import type { FileGlobs } from './contracts'

const cache = new Map<string, RegExp>()

/** Matches nothing: what an invalid glob compiles to. */
const NOTHING = /(?!)/

const escapeRegExp = (text: string) => text.replace(/[.+^${}()|[\]\\*?]/g, '\\$&')

/**
 * The index of the `]` closing the set opened at `open`, or -1 when the `[`
 * opens none and is literal. A `]` first in the set (after any `!`) is a
 * member, as in POSIX globs: `[]a]`, `[!]a]`.
 */
function setEnd(glob: string, open: number): number {
  const first = open + (glob[open + 1] === '!' ? 2 : 1)
  return glob.indexOf(']', first + 1)
}

/**
 * The comma-separated parts of the `{…}` at `open`, with nested braces and
 * sets kept whole, or `null` when the brace is never closed.
 */
function alternatives(glob: string, open: number) {
  const parts: string[] = []
  let depth = 0
  let start = open + 1
  for (let index = open + 1; index < glob.length; index++) {
    const char = glob[index]
    if (char === '[') {
      const end = setEnd(glob, index)
      if (end !== -1) index = end
    } else if (char === '{') depth++
    else if (char === '}' && depth > 0) depth--
    else if (char === '}') {
      parts.push(glob.slice(start, index))
      return { alternatives: parts, end: index }
    } else if (char === ',' && depth === 0) {
      parts.push(glob.slice(start, index))
      start = index + 1
    }
  }
  return null
}

/**
 * A glob as a regular expression body: `**` followed by a slash matches any
 * folders, `**` and `*` any text (`*` within a folder), `?` one character,
 * `{a,b}` alternatives (each a glob) and `[abc]`, `[a-z]` or `[!abc]` one
 * character of (or not of) a set. `?` and sets never match `/`.
 */
function source(glob: string): string {
  let out = ''
  for (let index = 0; index < glob.length; index++) {
    const char = glob[index]!
    if (char === '*' && glob[index + 1] === '*') {
      const slash = glob[index + 2] === '/'
      out += slash ? '(?:.*/)?' : '.*'
      index += slash ? 2 : 1
    } else if (char === '*') out += '[^/]*'
    else if (char === '?') out += '[^/]'
    else if (char === '{') {
      const parts = alternatives(glob, index)
      if (!parts) out += '\\{'
      else {
        out += `(?:${parts.alternatives.map(source).join('|')})`
        index = parts.end
      }
    } else if (char === '[') {
      const end = setEnd(glob, index)
      if (end === -1) out += '\\['
      else {
        const negated = glob[index + 1] === '!'
        const members = glob.slice(index + (negated ? 2 : 1), end).replace(/[\\\]^[]/g, '\\$&')
        // `/` stays out of the set, so a leading `-` cannot make it a range.
        out += negated ? `(?!/)[^${members}]` : `(?!/)[${members}]`
        index = end
      }
    } else out += escapeRegExp(char)
  }
  return out
}

/** `glob` compiled; an invalid one (`[z-a]`) matches nothing, so it cannot break other globs. */
function compile(glob: string): RegExp {
  try {
    return new RegExp(`^${source(glob)}$`, 'u')
  } catch {
    return NOTHING
  }
}

/** Whether a project-relative `path` matches `globs`; the last matching glob decides. */
export function matchesFiles(globs: FileGlobs, path: string): boolean {
  let matched = globs[0]?.startsWith('!') ?? false
  for (const glob of globs) {
    const exclude = glob.startsWith('!')
    const pattern = exclude ? glob.slice(1) : glob
    let compiled = cache.get(pattern)
    if (!compiled) cache.set(pattern, (compiled = compile(pattern)))
    if (compiled.test(path)) matched = !exclude
  }
  return matched
}
