/** Replace comments with spaces, preserving newlines, offsets, and trailing commas. */
export function blankJsoncComments(
  source: string,
  mode: 'strict' | 'tolerant' = 'tolerant'
): string {
  const len = source.length
  let cursor = 0
  let copyStart = 0
  let parts: string[] | null = null
  while (cursor < len) {
    const code = source.charCodeAt(cursor)
    if (code === 34) {
      cursor++
      while (cursor < len) {
        const ch = source.charCodeAt(cursor)
        if (ch === 92) cursor += 2
        else if (ch === 34) {
          cursor++
          break
        } else cursor++
      }
      continue
    }
    if (code !== 47) {
      cursor++
      continue
    }
    const next = source.charCodeAt(cursor + 1)
    if (next !== 47 && next !== 42) {
      cursor++
      continue
    }
    const start = cursor
    let end: number
    if (next === 47) {
      const newline = source.indexOf('\n', cursor + 2)
      end = newline < 0 ? len : newline
    } else {
      const close = source.indexOf('*/', cursor + 2)
      if (close < 0 && mode === 'strict') throw new SyntaxError('Unterminated block comment.')
      end = close < 0 ? len : close + 2
    }
    if (!parts) parts = []
    if (start > copyStart) parts.push(source.slice(copyStart, start))
    if (next === 47) {
      parts.push(' '.repeat(end - start))
    } else {
      parts.push(source.slice(start, end).replace(/[^\n]/g, ' '))
    }
    copyStart = end
    cursor = Math.max(end, cursor + 2)
  }
  if (!parts) return source
  if (copyStart < len) parts.push(source.slice(copyStart))
  return parts.join('')
}
