/** Match CodeMirror Text line-break normalization without touching LF-only ropes. */
export function normalizeLineEndings(text: string): string {
  return text.indexOf('\r') === -1 ? text : text.replace(/\r\n?/g, '\n')
}

/** Preserve unchanged prefixes/suffixes when a canonical source changes externally. */
export function documentChange(
  current: string,
  next: string
): { from: number; to: number; insert: string } {
  let prefix = 0
  const maxPrefix = Math.min(current.length, next.length)
  while (prefix < maxPrefix && current.charCodeAt(prefix) === next.charCodeAt(prefix)) prefix++
  let suffix = 0
  const maxSuffix = Math.min(current.length - prefix, next.length - prefix)
  while (
    suffix < maxSuffix &&
    current.charCodeAt(current.length - suffix - 1) === next.charCodeAt(next.length - suffix - 1)
  )
    suffix++
  return {
    from: prefix,
    to: current.length - suffix,
    insert: next.slice(prefix, next.length - suffix)
  }
}
