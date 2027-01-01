import type { ConsoleEntry, SourceLink } from './debuggerConsole'

/** Syntax-like colour for a debugger value preview. */
export function valueTone(value: string, type?: string): string {
  if (type === 'string' || /^(["'`]).*\1$/s.test(value)) return 'text-[#218358] dark:text-[#3dd68c]'
  if (type === 'number' || type === 'bigint' || /^-?(\d|Infinity|NaN)/.test(value))
    return 'text-[#0d74ce] dark:text-[#70b8ff]'
  if (type === 'boolean' || value === 'true' || value === 'false')
    return 'text-[#ab6400] dark:text-[#ffc53d]'
  if (value === 'undefined' || value === 'null' || type === 'undefined') return 'text-dimmed'
  if (type === 'function' || value.startsWith('function') || value.startsWith('ƒ'))
    return 'text-muted italic'
  return 'text-default'
}

export function baseName(path: string): string {
  return path.split(/[\\/]/).at(-1) ?? path
}

/** Splits console text around mapped `file.js:line` locations. */
export function consoleSegments(entry: ConsoleEntry): Array<{ text: string; link?: SourceLink }> {
  if (!entry.links?.length) return [{ text: entry.text }]
  const segments: Array<{ text: string; link?: SourceLink }> = []
  let rest = entry.text
  for (const link of entry.links) {
    const index = rest.indexOf(link.text)
    if (index < 0) continue
    if (index > 0) segments.push({ text: rest.slice(0, index) })
    segments.push({ text: link.text, link })
    rest = rest.slice(index + link.text.length)
  }
  if (rest) segments.push({ text: rest })
  return segments
}
