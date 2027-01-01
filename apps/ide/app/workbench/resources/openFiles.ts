import type { WorkspaceMove } from '@salplabs/ide-core/workspace'
import { isReadonlyResourcePath } from './resourceAccess'
import { documentPathSuffix, normalizeDocumentPath } from '~/workbench/editor/documentIdentity'

/** An open file. Keep this object and read its path when you need it, because a rename changes it. */
export type OpenFile = { readonly path: string; readonly readonly?: boolean }

class Entry {
  users = 0
  readers?: Set<symbol>
  constructor(public path: string) {}
  get readonly(): boolean {
    return !!this.readers?.size || isReadonlyResourcePath(this.path)
  }
}

type Change = { next?: Change & { path: string } }

/** The open files. All who use the same file get the same object. */
export class OpenFiles {
  // Only unfinished opens keep earlier changes alive. The registry only holds the tail.
  private latest: Change = {}

  readonly captureLocation = (path: string) => {
    let seen = this.latest
    return () => {
      while (seen.next) {
        if (documentPathSuffix(path, seen.next.path) !== null) return false
        seen = seen.next
      }
      return true
    }
  }

  readonly removed = (path: string) => {
    this.latest.next = { path }
    this.latest = this.latest.next
  }

  private readonly entries = new Set<Entry>()
  /** Two files can get the same path, if one of them was deleted. Then this has the first one. */
  private readonly byPath = new Map<string, Entry>()

  constructor(private readonly onClose?: (path: string) => void) {}

  at(path: string): OpenFile | undefined {
    return this.byPath.get(normalizeDocumentPath(path))
  }

  isReadonly(path: string): boolean {
    return this.at(path)?.readonly ?? isReadonlyResourcePath(path)
  }

  /** The file at `path`. It follows renames until `release`. */
  use(path: string, readonly = false): { file: OpenFile; release(): void } {
    const key = normalizeDocumentPath(path)
    let entry = this.byPath.get(key)
    if (!entry) {
      entry = new Entry(path)
      this.entries.add(entry)
      this.byPath.set(key, entry)
    }
    const file = entry
    file.users++
    const reader = readonly ? Symbol() : undefined
    if (reader) (file.readers ??= new Set()).add(reader)
    let released = false
    return {
      file,
      release: () => {
        if (released) return
        released = true
        if (reader) file.readers?.delete(reader)
        if (--file.users) return
        this.entries.delete(file)
        this.unindex(file)
        this.onClose?.(file.path)
      }
    }
  }

  /** A file or folder was renamed. Nothing else changes the path of an open file. */
  move(move: WorkspaceMove): void {
    for (const [from] of move.pairs) this.removed(from)
    const moved: Entry[] = []
    for (const entry of this.entries) {
      const next = move.destination(entry.path)
      if (next === undefined) continue
      this.unindex(entry)
      if (move.adoptReadonly && documentPathSuffix(entry.path, move.from) !== null)
        entry.readers = undefined
      entry.path = next
      moved.push(entry)
    }
    for (const entry of moved) {
      const key = normalizeDocumentPath(entry.path)
      if (!this.byPath.has(key)) this.byPath.set(key, entry)
    }
  }

  private unindex(entry: Entry): void {
    const key = normalizeDocumentPath(entry.path)
    if (this.byPath.get(key) !== entry) return
    this.byPath.delete(key)
    if (this.entries.size <= this.byPath.size) return
    for (const other of this.entries)
      if (other !== entry && normalizeDocumentPath(other.path) === key)
        return void this.byPath.set(key, other)
  }
}
