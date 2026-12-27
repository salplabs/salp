import type { SearchMatch, SearchMatchColumns } from '@salpland/protocol'

/** Empty columnar payload used by tests and cold search replies. */
export function emptySearchMatchColumns(): SearchMatchColumns {
  return {
    paths: [],
    pathIndex: [],
    line: [],
    column: [],
    endColumn: [],
    preview: [],
    previewStartColumn: [],
    previewTruncatedEnd: []
  }
}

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

/** Pack AoS rows into columnar wire form (tests / benchmarks). */
export function searchMatchColumnsFromMatches(matches: readonly SearchMatch[]): SearchMatchColumns {
  const paths: string[] = []
  const pathLookup = new Map<string, number>()
  const pathIndex = new Array<number>(matches.length)
  const line = new Array<number>(matches.length)
  const column = new Array<number>(matches.length)
  const endColumn = new Array<number>(matches.length)
  const preview = new Array<string>(matches.length)
  const previewStartColumn = new Array<number>(matches.length)
  const previewTruncatedEnd = new Array<boolean>(matches.length)
  for (let i = 0; i < matches.length; i++) {
    const hit = matches[i]!
    let index = pathLookup.get(hit.path)
    if (index === undefined) {
      index = paths.length
      pathLookup.set(hit.path, index)
      paths.push(hit.path)
    }
    pathIndex[i] = index
    line[i] = hit.line
    column[i] = hit.column
    endColumn[i] = hit.endColumn
    preview[i] = hit.preview
    previewStartColumn[i] = hit.previewStartColumn ?? 0
    previewTruncatedEnd[i] = hit.previewTruncatedEnd ?? false
  }
  return {
    paths,
    pathIndex,
    line,
    column,
    endColumn,
    preview,
    previewStartColumn,
    previewTruncatedEnd
  }
}
