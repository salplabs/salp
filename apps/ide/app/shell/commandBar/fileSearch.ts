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
  /** Where each file's names end. */
  const ends = new Uint32Array(length)
  const all = new Uint32Array(length)
  const joined = labels
    ? paths.map((path, index) => `${path} ${labels[index]}`).join('\n')
    : paths.join('\n')
  const text = joined.toLowerCase()
  // Lowercase is longer for a few letters, such as İ. Then each name has to be measured again.
  const isSameLength = text.length === joined.length
  let end = 0
  for (let index = 0; index < length; index++) {
    const name = paths[index]!
    const label = labels?.[index]
    end += (isSameLength ? name : name.toLowerCase()).length + 1
    if (label !== undefined) end += (isSameLength ? label : label.toLowerCase()).length + 1
    ends[index] = end
    all[index] = index
  }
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
