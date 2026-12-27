// The glob dialect of picomatch, which Dash matches files and JSON paths with:
// `*` stays within a segment, `**` spans segments, and neither matches a
// leading dot.

const SEGMENT = '(?!\\.)(?=.)'
const GLOBSTAR = '(?:(?!(?:/|^)\\.).)*?'
const patterns = new Map<string, (path: string) => boolean>()

function translate(glob: string): string {
  let source = ''
  let index = 0
  const groups: string[] = []
  const atSegmentStart = () => index === 0 || glob[index - 1] === '/'
  while (index < glob.length) {
    const char = glob[index]!
    const next = glob[index + 1]
    if (next === '(' && '@+*?!'.includes(char)) {
      groups.push(char === '!' ? ')$)[^/]*?)' : char === '@' ? ')' : ')' + char)
      source += char === '!' ? '(?:(?!(?:' : '(?:'
      index += 2
    } else if (char === '*' && next === '*' && atSegmentStart()) {
      let end = index
      while (glob[end] === '*') end++
      if (glob[end] === '/') {
        source += `(?:${GLOBSTAR}/|)`
        index = end + 1
      } else if (end === glob.length) {
        // `a/**` also matches `a`.
        source = source.endsWith('/')
          ? source.slice(0, -1) + `(?:/(?!\\.)${GLOBSTAR}|$)`
          : source + `(?!\\.)${GLOBSTAR}`
        index = end
      } else {
        source += `${SEGMENT}[^/]*?`
        index = end
      }
    } else if (char === '*') {
      const start = atSegmentStart()
      while (glob[index] === '*') index++
      source += (start ? SEGMENT : '') + '[^/]*?'
    } else if (char === '?') {
      source += (atSegmentStart() ? '(?!\\.)' : '') + '[^/]'
      index++
    } else if (char === '[' && glob.indexOf(']', index + 2) !== -1) {
      const end = glob.indexOf(']', index + 2)
      source += '[' + glob.slice(index + 1, end).replaceAll('\\', '\\\\') + ']'
      index = end + 1
    } else if (char === '{' && /^\{[^{}]*,[^{}]*\}/.test(glob.slice(index))) {
      groups.push('}')
      source += '(?:'
      index++
    } else if (char === '(' && glob.indexOf(')', index) !== -1) {
      groups.push(')')
      source += '(?:'
      index++
    } else if (groups.length > 0 && char === (groups[groups.length - 1] === '}' ? '}' : ')')) {
      const close = groups.pop()!
      source += close === '}' ? ')' : close
      index++
    } else if (groups.length > 0 && (char === '|' || (char === ',' && groups.includes('}')))) {
      source += '|'
      index++
    } else {
      if (char === '\\' && next !== undefined) index++
      source += glob[index]!.replace(/[\\^$.*+?()[\]{}|]/, '\\$&')
      index++
    }
  }
  return source
}

/** Compile `glob` once; every later use shares the result. */
export function matcher(glob: string): (path: string) => boolean {
  let matches = patterns.get(glob)
  if (!matches) {
    const negated = glob[0] === '!' && glob[1] !== '('
    const expression = new RegExp(`^(?:${translate(negated ? glob.slice(1) : glob)})$`)
    matches = path => path === glob || expression.test(path) !== negated
    patterns.set(glob, matches)
  }
  return matches
}

export function isMatch(path: string, glob: string | string[]): boolean {
  return Array.isArray(glob) ? glob.some(one => matcher(one)(path)) : matcher(glob)(path)
}

export function isGlob(path: string): boolean {
  return /[*?{}()[\]!]/.test(path)
}
