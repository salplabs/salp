import type { ProjectSearchMatch } from '@salpland/ide-runtime/protocol'

type SearchFileGroup = {
  path: string
  matches: ProjectSearchMatch[]
}

const PATH_COLLATOR = new Intl.Collator(undefined, { numeric: true })

/** Group matches by file, keeping files in path order and matches in line order. */
export function groupSearchMatches(matches: readonly ProjectSearchMatch[]): SearchFileGroup[] {
  const byPath = new Map<string, ProjectSearchMatch[]>()
  for (const match of matches) {
    const list = byPath.get(match.path)
    if (list) list.push(match)
    else byPath.set(match.path, [match])
  }
  return [...byPath.entries()]
    .sort(([a], [b]) => PATH_COLLATOR.compare(a, b))
    .map(([path, list]) => ({
      path,
      matches: list.sort((a, b) => a.line - b.line || a.column - b.column)
    }))
}

type SearchPreview = {
  before: string
  match: string
  after: string
}

/**
 * Split a match's line into display parts. Columns are 1-based UTF-16
 * offsets; long prefixes are elided so the match stays visible.
 */
export function searchPreview(
  match: ProjectSearchMatch,
  maxPrefix = 26,
  maxSuffix = 160
): SearchPreview {
  const line = match.preview
  const origin = match.previewStartColumn ?? 1
  const start = Math.max(0, Math.min(line.length, match.column - origin))
  const end = Math.max(start, Math.min(line.length, match.endColumn - origin))
  let before = line.slice(0, start).replace(/^\s+/, '')
  if (origin > 1) before = `…${before}`
  if (before.length > maxPrefix) before = `…${before.slice(-(maxPrefix - 1))}`
  return {
    before,
    match: line.slice(start, end),
    after: line.slice(end, end + maxSuffix) + (match.previewTruncatedEnd ? '…' : '')
  }
}

/** Split a comma-separated glob field ("BP/**, !*.png") into patterns. */
export function parseGlobList(value: string): string[] {
  return value
    .split(',')
    .map(part => part.trim())
    .filter(Boolean)
    .map(part =>
      part.includes('*') || part.includes('.') ? part : `${part.replace(/\/$/, '')}/**`
    )
}

export function searchMatchKey(match: ProjectSearchMatch): string {
  return `${match.path}\u0000${match.line}\u0000${match.column}`
}

/** Read one full source line on demand without splitting the entire document. */
export function searchSourceLine(source: string, line: number): string | undefined {
  let start = 0
  for (let current = 1; current < line; current++) {
    const end = source.indexOf('\n', start)
    if (end < 0) return undefined
    start = end + 1
  }
  if (start >= source.length) return undefined
  const newline = source.indexOf('\n', start)
  let end = newline < 0 ? source.length : newline
  if (newline >= 0 && end > start && source[end - 1] === '\r') end--
  return source.slice(start, end)
}
