import type { WorkspaceMove } from '@salplabs/ide-core/workspace'
import { createEffect, createMemo, createSignal, markRaw, type Accessor } from '@solidjs/signals'

import { Cell } from '~/shared/cell'
import ignore, { type Ignore } from 'ignore'
import type { ProjectFileSystem } from '@salplabs/ide-runtime/protocol'
import { shouldShowExplorerEntry } from '@salplabs/ide-runtime/browser/shell'
import { browserStorage, readStored, writeStored } from '~/shared/persistentStorage'
import {
  ancestorPaths,
  buildPathTree,
  compareFileTreeEntries,
  filterPaths,
  isPathEqualOrUnder,
  matchRanges,
  parentPath,
  type FileTreeEntry
} from './fileTree'

/** An entry where it shows. It stays the same object until something about it changes. */
export type ExplorerEntryRow = FileTreeEntry & {
  type: 'entry'
  key: string
  depth: number
  expanded: boolean
  loading: boolean
  ignored?: boolean
  highlights?: readonly (readonly [number, number])[]
}

type ExplorerInputRow = {
  type: 'input'
  key: string
  depth: number
  parent: string
  kind: 'file' | 'directory'
}

export type ExplorerRow = ExplorerEntryRow | ExplorerInputRow

const EXPLORER_INPUT_KEY = '\u0000explorer-input'
const FILTER_DEBOUNCE_MS = 120

/**
 * Lazily loaded project tree. Loaded folders live in one `Map` and expansion
 * in one `Set`; rows are a depth-first flattening of what is expanded, so an
 * expand/collapse costs O(visible rows) and never rebuilds the tree.
 */
export function useExplorerTree(options: {
  fs: () => ProjectFileSystem | null
  revisionNow?: () => number
  projectKey: () => string | undefined
  /** Its owner remembers it for each project. */
  filterInput: Accessor<string>
  setFilterInput: (value: string) => void
  listProjectFiles: () => Promise<string[]> | string[]
  onError: (message: string) => void
}) {
  const children = new Cell(new Map<string, FileTreeEntry[]>())
  const expanded = new Cell(new Set<string>())
  const listings = new Cell(new Map<string, Promise<FileTreeEntry[]>>())
  const refreshRequest = new Cell<{ manual: boolean } | null>(null)
  /** Pending inline "new file/folder" row. */
  const [pendingCreate, setPendingCreate] = createSignal<{
    parent: string
    kind: 'file' | 'directory'
  } | null>(null)
  const [renamingPath, setRenamingPath] = createSignal<string | null>(null)

  const { filterInput, setFilterInput } = options
  const [filterQuery, setFilterQuery] = createSignal('')
  const [filterLoading, setFilterLoading] = createSignal(false)
  const [filterTree, setFilterTree] = createSignal<Map<string, FileTreeEntry[]> | null>(null)
  const filterCollapsed = new Cell(new Set<string>())
  const [filterMatchCount, setFilterMatchCount] = createSignal(0)
  let filterTimer: ReturnType<typeof setTimeout> | null = null
  let filterSerial = 0

  const isFiltering = createMemo(() => filterQuery().length > 0)

  function storageKey() {
    const key = options.projectKey()
    return key ? `salp.explorer.${key}.expanded` : null
  }

  function saveExpanded(next: Set<string>) {
    expanded.set(next)
    const key = storageKey()
    if (key) writeStored(browserStorage(), key, JSON.stringify([...next]))
  }

  function readPersistedExpanded(): string[] {
    const key = storageKey()
    if (!key) return []
    try {
      const parsed = JSON.parse(readStored(browserStorage(), key) ?? '[]')
      return Array.isArray(parsed)
        ? parsed.filter((value): value is string => typeof value === 'string')
        : []
    } catch {
      return []
    }
  }

  // Read only ignore files in directories the user has listed. Keeping a
  // matcher with its listing also isolates late reads from previous projects.
  const rules = new WeakMap<FileTreeEntry[], Ignore>()
  type Match = (entry: FileTreeEntry) => boolean
  const included: Match = () => false
  const excluded: Match = () => true
  function matchChildren(
    parent: string,
    listing: FileTreeEntry[] | undefined,
    inherited: Match
  ): Match {
    const local = listing && rules.get(listing)
    if (!local || inherited === excluded) return inherited
    const start = parent ? parent.length + 1 : 0
    return entry => {
      const relative = entry.path.slice(start) + (entry.kind === 'directory' ? '/' : '')
      const result = local.test(relative)
      return result.ignored || (!result.unignored && inherited(entry))
    }
  }

  async function listDirectory(path: string): Promise<FileTreeEntry[]> {
    const fs = options.fs()
    if (!fs) return []
    const entries = await fs.list(path)
    const listing = entries
      .map((entry): FileTreeEntry => {
        const kind =
          entry.kind === 'directory' || (entry as { kind?: string }).kind === 'Directory'
            ? 'directory'
            : 'file'
        return { path: entry.path || entry.name, name: entry.name, kind }
      })
      .filter(shouldShowExplorerEntry)
      .sort(compareFileTreeEntries)
    const file = listing.find(entry => entry.kind === 'file' && entry.name === '.gitignore')
    if (file) {
      try {
        const text = await fs.readText(file.path)
        rules.set(listing, ignore({ ignorecase: false }).add(text))
      } catch {
        // A missing or unreadable decoration must never hide the directory.
      }
    }
    return listing
  }

  /**
   * Drop cached listings and expansion below folders that disappeared from a
   * reloaded parent, so a folder recreated under the same name starts empty.
   */
  function forgetRemovedDirectories(
    folders: Map<string, FileTreeEntry[]>,
    previous: readonly FileTreeEntry[],
    next: readonly FileTreeEntry[]
  ) {
    const removed = previous.filter(
      entry =>
        entry.kind === 'directory' &&
        !next.some(candidate => candidate.kind === 'directory' && candidate.path === entry.path)
    )
    if (removed.length === 0) return
    const isRemoved = (path: string) => removed.some(entry => isPathEqualOrUnder(path, entry.path))
    for (const cached of folders.keys()) if (isRemoved(cached)) folders.delete(cached)
    let kept: Set<string> | undefined
    for (const path of expanded.now) {
      if (isRemoved(path)) (kept ??= new Set(expanded.now)).delete(path)
    }
    if (kept) saveExpanded(kept)
  }

  /** Waits until a newer request for the folder has put its entries into the tree. */
  async function newerListing(path: string, fs: ProjectFileSystem | null): Promise<boolean> {
    for (let newer; (newer = listings.now.get(path));) await newer.catch(() => {})
    return options.fs() !== fs || children.now.has(path)
  }

  /** Load (or reload) one folder. Returns false when the folder is gone. */
  async function loadDirectory(path: string): Promise<boolean> {
    const fs = options.fs()
    const request = listDirectory(path)
    listings.set(new Map(listings.now).set(path, request))
    try {
      const entries = await request
      if (listings.now.get(path) !== request) return newerListing(path, fs)
      const previous = children.now.get(path)
      const folders = new Map(children.now).set(path, entries)
      if (previous) forgetRemovedDirectories(folders, previous, entries)
      children.set(folders)
      return true
    } catch (err) {
      if (listings.now.get(path) !== request) return newerListing(path, fs)
      if (path === '') options.onError(err instanceof Error ? err.message : String(err))
      const folders = new Map(children.now)
      folders.delete(path)
      children.set(folders)
      return false
    } finally {
      if (listings.now.get(path) === request) {
        const next = new Map(listings.now)
        next.delete(path)
        listings.set(next)
      }
    }
  }

  async function expand(path: string) {
    if (!expanded.now.has(path)) saveExpanded(new Set(expanded.now).add(path))
    if (!children.now.has(path)) {
      const ok = await loadDirectory(path)
      if (!ok) collapse(path)
    }
  }

  function collapse(path: string) {
    if (!expanded.now.has(path)) return
    const next = new Set(expanded.now)
    next.delete(path)
    saveExpanded(next)
  }

  function toggle(path: string) {
    if (isFiltering()) {
      const next = new Set(filterCollapsed.now)
      if (next.has(path)) next.delete(path)
      else next.add(path)
      filterCollapsed.set(next)
      return
    }
    if (expanded.now.has(path)) collapse(path)
    else void expand(path)
  }

  function collapseAll() {
    if (isFiltering()) {
      const all = new Set<string>()
      for (const [parent, list] of filterTree() ?? []) {
        if (parent) all.add(parent)
        for (const entry of list) if (entry.kind === 'directory') all.add(entry.path)
      }
      filterCollapsed.set(all)
      return
    }
    saveExpanded(new Set())
  }

  /** Expand every ancestor of `path` in parallel. */
  async function expandAncestors(path: string) {
    const ancestors = ancestorPaths(path)
    if (ancestors.some(path => !expanded.now.has(path))) {
      const next = new Set(expanded.now)
      for (const path of ancestors) next.add(path)
      saveExpanded(next)
    }
    await Promise.all(ancestors.filter(ancestor => !children.now.has(ancestor)).map(loadDirectory))
  }

  let justRead: { revision: number; paths: Set<string> } | undefined

  /** Reload the root plus every expanded folder (in parallel), keeping expansion state. */
  async function refresh(revision?: number) {
    const skip = justRead && justRead.revision === revision ? justRead.paths : undefined
    justRead = undefined
    if (!options.fs()) {
      children.set(new Map())
      return
    }
    const request = { manual: revision === undefined }
    refreshRequest.set(request)
    try {
      const targets = ['', ...expanded.now].filter(path => !skip?.has(path))
      // Drop cached folders that are collapsed: they reload on next expand.
      let kept: Map<string, FileTreeEntry[]> | undefined
      for (const cached of children.now.keys()) {
        if (cached !== '' && !expanded.now.has(cached))
          (kept ??= new Map(children.now)).delete(cached)
      }
      if (kept) children.set(kept)
      const results = await Promise.all(
        targets.map(async path => [path, await loadDirectory(path)] as const)
      )
      if (request !== refreshRequest.now) return
      const missing = results.filter(([path, ok]) => !ok && path !== '').map(([path]) => path)
      if (missing.length > 0) {
        const next = new Set(expanded.now)
        for (const path of missing) next.delete(path)
        saveExpanded(next)
      }
      if (!skip && filterQuery()) await runFilter(filterQuery())
    } finally {
      if (request === refreshRequest.now) refreshRequest.set(null)
    }
  }

  /** Refresh only the folders affected by a mutation. */
  async function refreshDirectories(paths: Iterable<string>) {
    const activation = options.fs()
    const unique = [...new Set(paths)].filter(path => path === '' || children.now.has(path))
    const revision = options.revisionNow?.()
    if (revision !== undefined) {
      if (justRead?.revision !== revision) justRead = { revision, paths: new Set() }
      for (const path of unique) justRead.paths.add(path)
    }
    await Promise.all(unique.map(loadDirectory))
    if (activation === options.fs() && filterQuery()) await runFilter(filterQuery())
  }

  /** Re-key expansion state and cached listings after a folder is renamed or moved. */
  function remapExpanded(move: WorkspaceMove) {
    const moved = (path: string) => move.destination(path) ?? path
    const affected = (path: string) => move.destination(path) !== undefined
    // An expanded folder without a listing would show as open and empty.
    if ([...children.now.keys()].some(affected))
      children.set(
        new Map(
          [...children.now].map(([path, entries]) => {
            if (!affected(path)) return [path, entries]
            const listing = entries.map(entry => ({ ...entry, path: moved(entry.path) }))
            const local = rules.get(entries)
            if (local) rules.set(listing, local)
            return [moved(path), listing]
          })
        )
      )
    if (![...expanded.now].some(affected)) return
    saveExpanded(new Set([...expanded.now].map(moved)))
  }

  async function runFilter(query: string) {
    const serial = ++filterSerial
    setFilterLoading(() => true)
    try {
      const files = await options.listProjectFiles()
      if (serial !== filterSerial) return
      const matches = filterPaths(files, query)
      setFilterMatchCount(() => matches.length)
      setFilterTree(() => buildPathTree(matches))
      filterCollapsed.set(new Set<string>())
    } catch (err) {
      if (serial === filterSerial) options.onError(err instanceof Error ? err.message : String(err))
    } finally {
      if (serial === filterSerial) setFilterLoading(() => false)
    }
  }

  function applyFilter(value: string, delay = FILTER_DEBOUNCE_MS) {
    if (filterTimer) clearTimeout(filterTimer)
    filterTimer = null
    const query = value.trim()
    if (!query) {
      filterSerial++
      setFilterQuery(() => '')
      setFilterTree(() => null)
      setFilterLoading(() => false)
      return
    }
    filterTimer = setTimeout(() => {
      filterTimer = null
      setFilterQuery(() => query)
      void runFilter(query)
    }, delay)
  }
  createEffect(filterInput, value => applyFilter(value), { defer: true })

  /** The rows of each listing, in its order, so that opening a folder only makes rows for its files. */
  const shownRows = new WeakMap<readonly FileTreeEntry[], ExplorerEntryRow[]>()
  /** Raw: a view reads thousands of rows, and a store would follow each of their fields. */
  const rows = createMemo<ExplorerRow[]>(() => {
    const out: ExplorerRow[] = []
    const create = pendingCreate()
    const map = children.value
    if (isFiltering()) {
      const tree = filterTree()
      if (!tree) return markRaw(out)
      const collapsed = filterCollapsed.value
      const query = filterQuery()
      const walk = (parent: string, depth: number, inherited: Match) => {
        const matches = matchChildren(parent, map.get(parent), inherited)
        for (const entry of tree.get(parent) ?? []) {
          const ignored = matches(entry)
          const isDirectory = entry.kind === 'directory'
          const open = isDirectory && !collapsed.has(entry.path)
          out.push({
            type: 'entry',
            key: entry.path,
            path: entry.path,
            name: entry.name,
            kind: entry.kind,
            depth,
            expanded: open,
            loading: false,
            ignored,
            highlights: matchRanges(entry.name, query)
          })
          if (open) walk(entry.path, depth + 1, ignored ? excluded : matches)
        }
      }
      walk('', 0, included)
      return markRaw(out)
    }

    const open = expanded.value
    const busy = listings.value
    const walk = (parent: string, depth: number, inherited: Match) => {
      const matches = matchChildren(parent, map.get(parent), inherited)
      if (create && create.parent === parent) {
        out.push({ type: 'input', key: EXPLORER_INPUT_KEY, depth, parent, kind: create.kind })
      }
      const entries = map.get(parent)
      if (!entries) return
      const known = shownRows.get(entries)
      const rows: ExplorerEntryRow[] = known ?? []
      if (!known) shownRows.set(entries, rows)
      for (let index = 0; index < entries.length; index++) {
        const entry = entries[index]!
        const isFolder = entry.kind === 'directory'
        const isOpen = isFolder && open.has(entry.path)
        const loading = isFolder && busy.has(entry.path) && !map.has(entry.path)
        const ignored = matches(entry)
        let row = rows[index]
        if (
          row?.depth !== depth ||
          row.expanded !== isOpen ||
          row.loading !== loading ||
          row.ignored !== ignored
        )
          rows[index] = row = {
            type: 'entry',
            key: entry.path,
            path: entry.path,
            name: entry.name,
            kind: entry.kind,
            depth,
            ignored,
            expanded: isOpen,
            loading
          }
        out.push(row)
        if (isOpen) walk(entry.path, depth + 1, ignored ? excluded : matches)
      }
    }
    walk('', 0, included)
    return markRaw(out)
  })

  function siblingNames(parent: string): string[] {
    return (children.now.get(parent) ?? []).map(entry => entry.name)
  }

  function findEntry(path: string): FileTreeEntry | null {
    const list = (isFiltering() ? filterTree() : children.now)?.get(parentPath(path))
    return list?.find(entry => entry.path === path) ?? null
  }

  async function initialize() {
    justRead = undefined
    listings.set(new Map())
    refreshRequest.set(null)
    children.set(new Map())
    expanded.set(new Set(readPersistedExpanded()))
    setPendingCreate(() => null)
    setRenamingPath(() => null)
    // No file of another project may show as a match in this one.
    applyFilter('')
    if (!options.fs()) return
    applyFilter(filterInput(), 0)
    await refresh()
  }

  function dispose() {
    if (filterTimer) clearTimeout(filterTimer)
    filterSerial++
    listings.set(new Map())
    refreshRequest.set(null)
  }

  return {
    rows,
    children: () => children.value,
    expanded: () => expanded.value,
    loading: () => refreshRequest.value?.manual ?? false,
    pendingCreate,
    setPendingCreate,
    renamingPath,
    setRenamingPath,
    filterInput,
    setFilterInput,
    filterLoading,
    filterMatchCount,
    isFiltering,
    initialize,
    refresh,
    refreshDirectories,
    expand,
    toggle,
    collapseAll,
    expandAncestors,
    remapExpanded,
    siblingNames,
    findEntry,
    dispose
  }
}
