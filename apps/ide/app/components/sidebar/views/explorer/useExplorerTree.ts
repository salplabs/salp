import { createEffect, createMemo, createSignal, markRaw, type Accessor } from '@solidjs/signals'

import ignore, { type Ignore } from 'ignore'
import type { ProjectFileSystem } from '@salplabs/ide-runtime/protocol'
import { shouldShowExplorerEntry } from '@salplabs/ide-runtime/browser/shell'
import { browserStorage, readStored, writeStored } from '~/utils/persistentStorage'
import {
  ancestorPaths,
  buildPathTree,
  compareFileTreeEntries,
  filterPaths,
  isPathEqualOrUnder,
  matchRanges,
  parentPath,
  type FileTreeEntry
} from '~/utils/fileTree'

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

export type ExplorerInputRow = {
  type: 'input'
  key: string
  depth: number
  parent: string
  kind: 'file' | 'directory'
}

export type ExplorerRow = ExplorerEntryRow | ExplorerInputRow

export const EXPLORER_INPUT_KEY = '\u0000explorer-input'
const FILTER_DEBOUNCE_MS = 120

/**
 * Lazily loaded project tree. Loaded folders live in one `Map` and expansion
 * in one `Set`; rows are a depth-first flattening of what is expanded, so an
 * expand/collapse costs O(visible rows) and never rebuilds the tree.
 */
export function useExplorerTree(options: {
  fs: () => ProjectFileSystem | null
  projectKey: () => string | undefined
  /** Its owner remembers it for each project. */
  filterInput: Accessor<string>
  setFilterInput: (value: string) => void
  listProjectFiles: () => Promise<string[]> | string[]
  onError: (message: string) => void
}) {
  let currentChildren = new Map<string, FileTreeEntry[]>()
  const [children, setChildren] = createSignal(new Map<string, FileTreeEntry[]>())
  function replaceChildren(next: typeof currentChildren) {
    currentChildren = next
    setChildren(() => new Map(next))
  }
  let currentExpanded = new Set<string>()
  const [expanded, setExpanded] = createSignal(new Set<string>())
  function replaceExpanded(next: typeof currentExpanded) {
    currentExpanded = next
    setExpanded(() => new Set(next))
  }
  let currentLoading = new Set<string>()
  const [loadingDirs, setLoadingDirs] = createSignal(new Set<string>())
  function replaceLoadingDirs(next: typeof currentLoading) {
    currentLoading = next
    setLoadingDirs(() => new Set(next))
  }
  const [loading, writeLoading] = createSignal(false)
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
  let currentCollapsed = new Set<string>()
  const [filterCollapsed, setFilterCollapsed] = createSignal(new Set<string>())
  function replaceFilterCollapsed(next: typeof currentCollapsed) {
    currentCollapsed = next
    setFilterCollapsed(() => new Set(next))
  }
  const [filterMatchCount, setFilterMatchCount] = createSignal(0)
  let filterTimer: ReturnType<typeof setTimeout> | null = null
  let filterSerial = 0
  let loadSerial = 0

  const isFiltering = createMemo(() => filterQuery().length > 0)

  function storageKey() {
    const key = options.projectKey()
    return key ? `salp.explorer.${key}.expanded` : null
  }

  function persistExpanded() {
    const key = storageKey()
    if (key) writeStored(browserStorage(), key, JSON.stringify([...currentExpanded]))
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

  function setLoading(path: string, value: boolean) {
    const next = new Set(currentLoading)
    if (value) next.add(path)
    else next.delete(path)
    replaceLoadingDirs(next)
  }

  /**
   * Drop cached listings and expansion below folders that disappeared from a
   * reloaded parent, so a folder recreated under the same name starts empty.
   */
  function forgetRemovedDirectories(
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
    for (const cached of [...currentChildren.keys()]) {
      if (isRemoved(cached)) currentChildren.delete(cached)
    }
    let collapsed = false
    for (const path of [...currentExpanded]) {
      if (isRemoved(path)) collapsed = currentExpanded.delete(path) || collapsed
    }
    if (collapsed) {
      setExpanded(() => new Set(currentExpanded))
      persistExpanded()
    }
  }

  /** Load (or reload) one folder. Returns false when the folder is gone. */
  async function loadDirectory(path: string): Promise<boolean> {
    const serial = loadSerial
    setLoading(path, true)
    try {
      const entries = await listDirectory(path)
      if (serial !== loadSerial) return true
      const previous = currentChildren.get(path)
      currentChildren.set(path, entries)
      if (previous) forgetRemovedDirectories(previous, entries)
      setChildren(() => new Map(currentChildren))
      return true
    } catch (err) {
      if (serial !== loadSerial) return true
      if (path === '') options.onError(err instanceof Error ? err.message : String(err))
      currentChildren.delete(path)
      setChildren(() => new Map(currentChildren))
      return false
    } finally {
      setLoading(path, false)
    }
  }

  async function expand(path: string) {
    if (!currentExpanded.has(path)) {
      currentExpanded.add(path)
      setExpanded(() => new Set(currentExpanded))
      persistExpanded()
    }
    if (!currentChildren.has(path)) {
      const ok = await loadDirectory(path)
      if (!ok) collapse(path)
    }
  }

  function collapse(path: string) {
    if (!currentExpanded.delete(path)) return
    setExpanded(() => new Set(currentExpanded))
    persistExpanded()
  }

  function toggle(path: string) {
    if (isFiltering()) {
      const next = new Set(currentCollapsed)
      if (next.has(path)) next.delete(path)
      else next.add(path)
      replaceFilterCollapsed(next)
      return
    }
    if (currentExpanded.has(path)) collapse(path)
    else void expand(path)
  }

  function collapseAll() {
    if (isFiltering()) {
      const all = new Set<string>()
      for (const [parent, list] of filterTree() ?? []) {
        if (parent) all.add(parent)
        for (const entry of list) if (entry.kind === 'directory') all.add(entry.path)
      }
      replaceFilterCollapsed(all)
      return
    }
    replaceExpanded(new Set<string>())
    persistExpanded()
  }

  /** Expand every ancestor of `path` in parallel. */
  async function expandAncestors(path: string) {
    const ancestors = ancestorPaths(path)
    let changed = false
    for (const ancestor of ancestors) {
      if (!currentExpanded.has(ancestor)) {
        currentExpanded.add(ancestor)
        changed = true
      }
    }
    if (changed) {
      setExpanded(() => new Set(currentExpanded))
      persistExpanded()
    }
    await Promise.all(
      ancestors.filter(ancestor => !currentChildren.has(ancestor)).map(loadDirectory)
    )
  }

  /** Reload the root plus every expanded folder (in parallel), keeping expansion state. */
  async function refresh() {
    if (!options.fs()) {
      replaceChildren(new Map())
      return
    }
    writeLoading(() => true)
    try {
      const targets = ['', ...currentExpanded]
      // Drop cached folders that are collapsed: they reload on next expand.
      for (const cached of [...currentChildren.keys()]) {
        if (cached !== '' && !currentExpanded.has(cached)) currentChildren.delete(cached)
      }
      const results = await Promise.all(
        targets.map(async path => [path, await loadDirectory(path)] as const)
      )
      const missing = results.filter(([path, ok]) => !ok && path !== '').map(([path]) => path)
      if (missing.length > 0) {
        for (const path of missing) currentExpanded.delete(path)
        setExpanded(() => new Set(currentExpanded))
        persistExpanded()
      }
      if (filterQuery()) await runFilter(filterQuery())
    } finally {
      writeLoading(() => false)
    }
  }

  /** Refresh only the folders affected by a mutation. */
  async function refreshDirectories(paths: Iterable<string>) {
    const unique = [...new Set(paths)].filter(path => path === '' || currentChildren.has(path))
    await Promise.all(unique.map(loadDirectory))
    if (filterQuery()) await runFilter(filterQuery())
  }

  /** Re-key expansion state and cached listings after a folder is renamed or moved. */
  function remapExpanded(from: string, to: string) {
    const moved = (path: string) =>
      isPathEqualOrUnder(path, from) ? `${to}${path.slice(from.length)}` : path
    // An expanded folder without a listing would show as open and empty.
    if ([...currentChildren.keys()].some(path => isPathEqualOrUnder(path, from)))
      replaceChildren(
        new Map(
          [...currentChildren].map(([path, entries]) => {
            if (!isPathEqualOrUnder(path, from)) return [path, entries]
            const listing = entries.map(entry => ({ ...entry, path: moved(entry.path) }))
            const local = rules.get(entries)
            if (local) rules.set(listing, local)
            return [moved(path), listing]
          })
        )
      )
    if (![...currentExpanded].some(path => isPathEqualOrUnder(path, from))) return
    replaceExpanded(new Set([...currentExpanded].map(moved)))
    persistExpanded()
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
      replaceFilterCollapsed(new Set<string>())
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
    const map = children()
    if (isFiltering()) {
      const tree = filterTree()
      if (!tree) return markRaw(out)
      const collapsed = filterCollapsed()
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

    const open = expanded()
    const busy = loadingDirs()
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
        const loading = isFolder && busy.has(entry.path)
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
    return (currentChildren.get(parent) ?? []).map(entry => entry.name)
  }

  function findEntry(path: string): FileTreeEntry | null {
    const list = (isFiltering() ? filterTree() : currentChildren)?.get(parentPath(path))
    return list?.find(entry => entry.path === path) ?? null
  }

  async function initialize() {
    loadSerial++
    replaceChildren(new Map())
    replaceExpanded(new Set(readPersistedExpanded()))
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
    loadSerial++
  }

  return {
    rows,
    children,
    expanded,
    loading,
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
