/**
 * Pure helpers behind the sidebar file trees (explorer, source control,
 * search results). Kept framework-free so they are cheap to unit test.
 */
import { windowsNameError } from '@salplabs/ide-runtime/browser/shell'
import type { GitFileStatus } from '@salplabs/ide-runtime/protocol'

export type FileTreeEntry = {
  path: string
  name: string
  kind: 'file' | 'directory'
}

const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' })

/** Folders first, then natural name order (`entity2` before `entity10`). */
export function compareFileTreeEntries(a: FileTreeEntry, b: FileTreeEntry): number {
  if (a.kind !== b.kind) return a.kind === 'directory' ? -1 : 1
  return collator.compare(a.name, b.name)
}

/** Drop nested entries whose ancestor is also part of the selection. */
export function topLevelEntries<T extends { path: string }>(entries: readonly T[]): T[] {
  const paths = new Set(entries.map(entry => entry.path))
  return entries.filter(entry => !ancestorPaths(entry.path).some(ancestor => paths.has(ancestor)))
}

export function parentPath(path: string): string {
  const slash = path.lastIndexOf('/')
  return slash < 0 ? '' : path.slice(0, slash)
}

export function baseName(path: string): string {
  return path.slice(path.lastIndexOf('/') + 1)
}

/** `a/b/c` → `['a', 'a/b']` (shallow first, excluding the path itself). */
export function ancestorPaths(path: string): string[] {
  const out: string[] = []
  let index = path.indexOf('/')
  while (index >= 0) {
    out.push(path.slice(0, index))
    index = path.indexOf('/', index + 1)
  }
  return out
}

export function isPathEqualOrUnder(path: string, root: string): boolean {
  return root === '' || path === root || path.startsWith(`${root}/`)
}

/**
 * Group flat file paths into a directory → sorted children map. Every
 * ancestor directory is materialized; `''` is the root.
 */
export function buildPathTree(paths: Iterable<string>): Map<string, FileTreeEntry[]> {
  const children = new Map<string, FileTreeEntry[]>()
  const seenDirectories = new Set<string>([''])
  const push = (parent: string, entry: FileTreeEntry) => {
    const list = children.get(parent)
    if (list) list.push(entry)
    else children.set(parent, [entry])
  }
  for (const path of paths) {
    const parent = parentPath(path)
    if (!seenDirectories.has(parent)) {
      // Shared parents are already complete. Walk only the missing suffix,
      // then insert shallowest first to preserve tree and Map iteration order.
      const missing: string[] = []
      let directory = parent
      while (!seenDirectories.has(directory)) {
        missing.push(directory)
        directory = parentPath(directory)
      }
      for (let index = missing.length - 1; index >= 0; index--) {
        const directory = missing[index]!
        seenDirectories.add(directory)
        push(parentPath(directory), {
          path: directory,
          name: baseName(directory),
          kind: 'directory'
        })
      }
    }
    push(parent, { path, name: baseName(path), kind: 'file' })
  }
  for (const list of children.values()) list.sort(compareFileTreeEntries)
  return children
}

/**
 * Collapse single-child directory chains (`a` → `a/b` → files) into one
 * entry labelled `a/b`, like VS Code's compact folders. Returns the label to
 * render and the deepest directory the chain resolves to.
 */
export function compactDirectoryChain(
  children: ReadonlyMap<string, readonly FileTreeEntry[]>,
  entry: FileTreeEntry
): { label: string; path: string } {
  let label = entry.name
  let path = entry.path
  for (;;) {
    const list = children.get(path)
    if (!list || list.length !== 1 || list[0]!.kind !== 'directory') break
    path = list[0]!.path
    label = `${label}/${list[0]!.name}`
  }
  return { label, path }
}

/** Case-insensitive substring ranges of `query` in `text` (non-overlapping). */
export function matchRanges(text: string, query: string): Array<[number, number]> {
  if (!query) return []
  const haystack = text.toLowerCase()
  const needle = query.toLowerCase()
  const out: Array<[number, number]> = []
  let from = 0
  for (;;) {
    const index = haystack.indexOf(needle, from)
    if (index < 0) break
    out.push([index, index + needle.length])
    from = index + needle.length
  }
  return out
}

/** The folder that a new file next to this entry belongs to: the entry itself if it is one. */
export const directoryOf = (entry: Pick<FileTreeEntry, 'path' | 'kind'> | null) =>
  !entry ? '' : entry.kind === 'directory' ? entry.path : parentPath(entry.path)

/** A filter stops after this many files. */
export const MOST_MATCHES = 5000

/** Paths whose project-relative path contains `query` (case-insensitive). */
export function filterPaths(
  paths: readonly string[],
  query: string,
  limit = MOST_MATCHES
): string[] {
  const needle = query.trim().toLowerCase()
  if (!needle) return []
  const out: string[] = []
  for (const path of paths) {
    if (path.toLowerCase().includes(needle)) {
      out.push(path)
      if (out.length >= limit) break
    }
  }
  return out
}

export type GitDecoration = {
  tone: 'modified' | 'added' | 'deleted' | 'conflict' | 'renamed'
  letter: string
  tooltip: string
}

const TONE_PRIORITY: Record<GitDecoration['tone'], number> = {
  conflict: 5,
  modified: 4,
  deleted: 3,
  renamed: 2,
  added: 1
}

export function gitDecorationFor(status: GitFileStatus): GitDecoration {
  if (status.conflict) return { tone: 'conflict', letter: '!', tooltip: 'Conflicting changes' }
  if (status.untracked) return { tone: 'added', letter: 'U', tooltip: 'Untracked' }
  const codes = `${status.indexStatus}${status.worktreeStatus}`
  if (codes.includes('D'))
    return {
      tone: 'deleted',
      letter: 'D',
      tooltip: status.staged && !status.unstaged ? 'Deleted (staged)' : 'Deleted'
    }
  if (codes.includes('R')) return { tone: 'renamed', letter: 'R', tooltip: 'Renamed' }
  if (codes.includes('A')) return { tone: 'added', letter: 'A', tooltip: 'Added' }
  return {
    tone: 'modified',
    letter: 'M',
    tooltip: status.staged && !status.unstaged ? 'Modified (staged)' : 'Modified'
  }
}

type GitDecorationIndex = {
  files: Map<string, GitDecoration>
  /** Strongest decoration among each directory's descendants. */
  directories: Map<string, GitDecoration>
  /** Untracked directories reported as a single entry; everything below is untracked. */
  untrackedRoots: string[]
}

/** Index git status entries for O(1) lookups while rendering tree rows. */
export function indexGitDecorations(entries: readonly GitFileStatus[]): GitDecorationIndex {
  const files = new Map<string, GitDecoration>()
  const directories = new Map<string, GitDecoration>()
  const untrackedRoots: string[] = []
  for (const entry of entries) {
    const decoration = gitDecorationFor(entry)
    if (entry.directory) {
      untrackedRoots.push(entry.path.replace(/\/$/, ''))
      directories.set(entry.path.replace(/\/$/, ''), decoration)
    } else {
      files.set(entry.path, decoration)
    }
    for (const ancestor of ancestorPaths(entry.path.replace(/\/$/, ''))) {
      const current = directories.get(ancestor)
      if (!current || TONE_PRIORITY[decoration.tone] > TONE_PRIORITY[current.tone]) {
        directories.set(ancestor, decoration)
      }
    }
  }
  return { files, directories, untrackedRoots }
}

const UNTRACKED_DECORATION: Readonly<GitDecoration> = Object.freeze({
  tone: 'added',
  letter: 'U',
  tooltip: 'Untracked'
})

/** Viewport rows look decorations up on every update, so untracked paths share one value. */
export function lookupGitDecoration(
  index: {
    readonly files: ReadonlyMap<string, Readonly<GitDecoration>>
    readonly directories: ReadonlyMap<string, Readonly<GitDecoration>>
    readonly untrackedRoots: readonly string[]
  },
  path: string,
  kind: 'file' | 'directory'
): Readonly<GitDecoration> | undefined {
  const direct = kind === 'file' ? index.files.get(path) : index.directories.get(path)
  if (direct) return direct
  for (const root of index.untrackedRoots) {
    if (isPathEqualOrUnder(path, root)) return UNTRACKED_DECORATION
  }
  return undefined
}

/**
 * The name a rename of the file `original` asks for. Its field starts with only
 * the stem selected, so typing a full name leaves the old extension behind it
 * (`new.png.png`).
 */
export function renamedFileName(value: string, original: string): string {
  const name = value.trim()
  const dot = original.lastIndexOf('.')
  const extension = dot > 0 ? original.slice(dot).toLowerCase() : ''
  const doubled = extension + extension
  return extension &&
    name.length > doubled.length &&
    name.toLowerCase().endsWith(doubled) &&
    !original.toLowerCase().endsWith(doubled)
    ? name.slice(0, -extension.length)
    : value
}

/** Validate a name typed into an inline create/rename input. */
export function validateEntryName(
  value: string,
  siblings: readonly string[],
  original?: string
): { text: string; severity: 'error' | 'warning' } | null {
  const name = value.trim()
  if (!name) return { text: 'A file or folder name must be provided.', severity: 'error' }
  if (name.startsWith('/') || name.endsWith('/'))
    return { text: 'A name cannot start or end with a slash.', severity: 'error' }
  if (/[\\:*?"<>|]/.test(name))
    return {
      text: `“${name}” contains characters that are not allowed in file names.`,
      severity: 'error'
    }
  if (name.split('/').some(segment => segment === '.' || segment === '..' || segment === '')) {
    return { text: 'A name cannot contain empty, “.” or “..” segments.', severity: 'error' }
  }
  for (const segment of name.split('/')) {
    const text = windowsNameError(segment)
    if (text) return { text, severity: 'error' }
  }
  const first = name.split('/')[0]!.toLowerCase()
  if (
    name.toLowerCase() !== original?.toLowerCase() &&
    siblings.some(sibling => sibling.toLowerCase() === first) &&
    !name.includes('/')
  ) {
    return {
      text: `A file or folder “${name}” already exists at this location.`,
      severity: 'error'
    }
  }
  if (name !== value)
    return { text: 'Leading or trailing whitespace will be removed.', severity: 'warning' }
  return null
}

/** The row with this key. A plain loop: this runs per key press, over every open file. */
export function findRow<Row extends { key: string }>(rows: readonly Row[], key: string | null) {
  if (key === null) return undefined
  for (let index = 0; index < rows.length; index++) if (rows[index]!.key === key) return rows[index]
  return undefined
}
