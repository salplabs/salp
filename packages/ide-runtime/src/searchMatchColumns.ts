import type { SearchMatch, SearchMatchColumns } from '@salplabs/protocol'

/** Expand columnar search hits into the AoS rows UI/session code already consumes. */
export function searchMatchesFromColumns(columns: SearchMatchColumns): SearchMatch[] {
  const count = columns?.pathIndex?.length ?? 0
  const matches: SearchMatch[] = new Array(count)
  for (let i = 0; i < count; i++) {
    const start = columns.previewStartColumn[i] ?? 0
    matches[i] = {
      path: columns.paths[columns.pathIndex[i]!] ?? '',
      line: columns.line[i]!,
      column: columns.column[i]!,
      endColumn: columns.endColumn[i]!,
      preview: columns.preview[i]!,
      ...(start > 0 ? { previewStartColumn: start } : {}),
      ...(columns.previewTruncatedEnd[i] ? { previewTruncatedEnd: true } : {})
    }
  }
  return matches
}
