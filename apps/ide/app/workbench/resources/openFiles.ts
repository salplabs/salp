import { documentPathSuffix, normalizeDocumentPath } from '../editor/documentIdentity'

/** An open file. Keep this object and read its path when you need it, because a rename changes it. */
export type OpenFile = { readonly path: string }

type Entry = { path: string; users: number }

/** The open files. All who use the same file get the same object. */
export class OpenFiles {
  private readonly entries = new Set<Entry>()
  /** Two files can get the same path, if one of them was deleted. Then this has the first one. */
  private readonly byPath = new Map<string, Entry>()

  /** The file at `path`. It follows renames until `release`. */
  use(path: string): { file: OpenFile; release(): void } {
    const key = normalizeDocumentPath(path)
    let entry = this.byPath.get(key)
    if (!entry) {
      entry = { path, users: 0 }
      this.entries.add(entry)
      this.byPath.set(key, entry)
    }
    const file = entry
    file.users++
    let released = false
    return {
      file,
      release: () => {
        if (released) return
        released = true
        if (--file.users) return
        this.entries.delete(file)
        this.unindex(file)
      }
    }
  }

  /** A file or folder was renamed. Nothing else changes the path of an open file. */
  move(from: string, to: string): void {
    const moved: Entry[] = []
    for (const entry of this.entries) {
      const suffix = documentPathSuffix(entry.path, from)
      if (suffix === null) continue
      this.unindex(entry)
      entry.path = to + suffix
      moved.push(entry)
    }
    for (const entry of moved) {
      const key = normalizeDocumentPath(entry.path)
      if (!this.byPath.has(key)) this.byPath.set(key, entry)
    }
  }

  private unindex(entry: Entry): void {
    const key = normalizeDocumentPath(entry.path)
    if (this.byPath.get(key) === entry) this.byPath.delete(key)
  }
}
