const indentOf = (line: string) => line.length - line.trimStart().length

/**
 * The lines of a file from the first that contains `from` up to the next that contains
 * `to`, without their shared indentation. A block that starts on the last line is shown whole. Fails when the file no longer has them, so a
 * guide cannot show something its pack does not contain.
 */
export function excerpt(source: string, from?: string, to?: string): string {
  const lines = source.trimEnd().split(/\r?\n/)
  const find = (text: string, start: number) => {
    const index = lines.findIndex((line, at) => at >= start && line.includes(text))
    if (index < 0) throw new Error(`No line contains ${text}`)
    return index
  }
  const first = from ? find(from, 0) : 0
  let last = to ? find(to, first) : from ? first : lines.length - 1
  if (/[{[]$/.test(lines[last]!)) {
    const indent = indentOf(lines[last]!)
    last = lines.findIndex((line, at) => at > last && indentOf(line) <= indent)
  }
  const shown = lines.slice(first, last + 1)
  const indent = Math.min(...shown.filter(line => line.trim()).map(indentOf))
  return shown.map(line => line.slice(indent)).join('\n')
}
