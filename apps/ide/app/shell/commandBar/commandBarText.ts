/** Framework-independent command scopes and match presentation. */
export type CommandBarMode = 'quickOpen' | 'commands'

/** Which result source the current query targets. */
export type CommandBarScope =
  | 'projects'
  | 'files'
  | 'symbols'
  | 'workspaceSymbols'
  | 'features'
  | 'commands'

/** `library`: the Library shows, where a search without a prefix finds projects. */
export function commandBarScope(
  mode: CommandBarMode | undefined,
  query: string,
  library = false
): CommandBarScope {
  if (mode === 'commands') return 'commands'
  const raw = query.trimStart()
  if (raw.startsWith('@')) return 'symbols'
  if (raw.startsWith('#')) return 'workspaceSymbols'
  if (raw.startsWith('.')) return 'features'
  if (raw.startsWith('>')) return 'commands'
  return library ? 'projects' : 'files'
}

/** The part of the query that should be matched against item text. */
export function commandBarSearchText(scope: CommandBarScope, query: string): string {
  const raw = query.trim()
  if (scope === 'symbols') return raw.replace(/^@\s*/, '')
  if (scope === 'workspaceSymbols') return raw.replace(/^#\s*/, '')
  if (scope === 'features') return raw.replace(/^\.\s*/, '')
  if (scope === 'commands') return raw.replace(/^>\s*/, '')
  return raw
}

/** Splits `text` around case-insensitive occurrences of `query` for match highlighting. */
export function highlightSegments(
  text: string,
  query: string
): Array<{ text: string; match: boolean }> {
  const needle = query.trim().toLowerCase()
  if (!needle) return [{ text, match: false }]
  const haystack = text.toLowerCase()
  const segments: Array<{ text: string; match: boolean }> = []
  let cursor = 0
  for (let index = haystack.indexOf(needle); index >= 0; index = haystack.indexOf(needle, cursor)) {
    if (index > cursor) segments.push({ text: text.slice(cursor, index), match: false })
    segments.push({ text: text.slice(index, index + needle.length), match: true })
    cursor = index + needle.length
  }
  if (cursor < text.length) segments.push({ text: text.slice(cursor), match: false })
  return segments
}
