/** Finds files by a part of their path or label, ignoring case. */
export type FileSearch = {
  readonly paths: readonly string[]
  readonly labels: readonly string[] | undefined
  /** Positions of the matching files, in order. */
  find(text: string): Uint32Array
}

/**
 * All names form one text, so a search is a single native scan over it instead of a call for each
 * file, and the index is one string and one array however many files there are.
 */
export function createFileSearch(paths: readonly string[], labels?: readonly string[]): FileSearch {
  const { length } = paths
  const names: string[] = []
  /** Where each file's names end. */
  const ends = new Uint32Array(length)
  const all = new Uint32Array(length)
  let end = 0
  for (let index = 0; index < length; index++) {
    const name = (labels ? `${paths[index]} ${labels[index]}` : paths[index]!).toLowerCase()
    names.push(name)
    end += name.length + 1
    ends[index] = end
    all[index] = index
  }
  const text = names.join('\n')
  const found = new Uint32Array(length)
  return {
    paths,
    labels,
    find(query) {
      const needle = query.trim().toLowerCase()
      if (!needle) return all
      let count = 0
      let file = 0
      for (let at = text.indexOf(needle); at >= 0; at = text.indexOf(needle, ends[file])) {
        while (ends[file]! <= at) file++
        found[count++] = file
        if (file + 1 === length) break
      }
      return found.slice(0, count)
    }
  }
}
