import { createEffect, createMemo, createSignal, onCleanup } from '@solidjs/signals'
import type { ProjectSearchMatch, ProjectSearchQuery } from '@salplabs/ide-runtime/protocol'
import { writeClipboardText } from '@salplabs/ui'
import {
  groupSearchMatches,
  parseGlobList,
  searchMatchKey,
  searchSourceLine
} from './searchResults'
import type { SearchHost } from './searchHost'
import type { SidebarOpenOptions } from '~/shell/sidebar/sidebarHost'
import { createPanelDraft } from '~/shell/sidebar/draft'
import { usePanelOwner, type PanelDependencies } from '~/shell/sidebar/owner'

export type SearchRow =
  | { type: 'file'; key: string; path: string; count: number }
  | { type: 'match'; key: string; path: string; match: ProjectSearchMatch }

const DEFAULTS = {
  query: '',
  replacement: '',
  include: '',
  exclude: '',
  caseSensitive: false,
  wholeWord: false,
  regex: false,
  showReplace: false,
  showDetails: false
}
/** A change to one of these asks for other results. */
const CRITERIA = ['query', 'caseSensitive', 'wholeWord', 'regex', 'include', 'exclude'] as const
const TYPING_PAUSE = 280

export type Search = ReturnType<typeof createSearch>

/** What the Search view reads and does. Its settings stay with the project. */
export function createSearch(options: PanelDependencies<SearchHost>) {
  const { host } = options
  const owner = usePanelOwner(options)
  const revision = owner.revision
  const [settings, change] = createPanelDraft(host, 'search', DEFAULTS)
  const [collapsed, setCollapsed] = createSignal<ReadonlySet<string>>(
    () => (revision(), new Set<string>())
  )
  const [dismissed, setDismissed] = createSignal<ReadonlySet<string>>(
    () => (revision(), new Set<string>())
  )
  /** The query whose results show, or null while they belong to other settings. */
  const [answered, setAnswered] = createSignal<ProjectSearchQuery | null>(() => (revision(), null))
  let asked: ProjectSearchQuery | null = null
  let timer: ReturnType<typeof setTimeout> | undefined

  // Rows are made once for each result, so folding and dismissing files only chooses among them.
  const groups = createMemo(() =>
    groupSearchMatches(host.search.matches).map(({ path, matches }) => ({
      path,
      file: { type: 'file', key: `f:${path}`, path, count: matches.length } as SearchRow,
      matches: matches.map((match): SearchRow => ({
        type: 'match',
        key: `m:${searchMatchKey(match)}`,
        path,
        match
      }))
    }))
  )
  const shown = createMemo(() => {
    const hidden = dismissed()
    return hidden.size ? groups().filter(group => !hidden.has(group.path)) : groups()
  })
  const rows = createMemo(() => {
    const folded = collapsed()
    const list: SearchRow[] = []
    for (const group of shown()) {
      list.push(group.file)
      if (!folded.has(group.path)) for (const match of group.matches) list.push(match)
    }
    return list
  })
  const resultCount = createMemo(() =>
    shown().reduce((sum, group) => sum + group.matches.length, 0)
  )

  function invalidate() {
    clearTimeout(timer)
    asked = null
    setAnswered(null)
    owner.dismiss()
  }
  function search() {
    if (owner.disposed) return
    invalidate()
    setDismissed(new Set<string>())
    setCollapsed(new Set<string>())
    if (!settings.query) return host.clearSearch()
    const query: ProjectSearchQuery = {
      pattern: settings.query,
      caseSensitive: settings.caseSensitive,
      wholeWord: settings.wholeWord,
      regex: settings.regex,
      includeGlobs: parseGlobList(settings.include),
      excludeGlobs: parseGlobList(settings.exclude)
    }
    asked = query
    const { current } = owner.capture()
    owner.run(async () => {
      await host.find(query)
      if (asked === query && current()) setAnswered(query)
    })
  }
  /** Changes settings, and searches again soon if they ask for other results. */
  function update(patch: Partial<typeof DEFAULTS>) {
    if (owner.disposed) return
    const other = CRITERIA.some(key => key in patch && patch[key] !== settings[key])
    change(patch)
    if (!other) return
    invalidate()
    const { current } = owner.capture()
    timer = setTimeout(() => {
      if (current()) search()
    }, TYPING_PAUSE)
  }
  function clear() {
    if (owner.disposed) return
    invalidate()
    change({ query: '', replacement: '' })
    host.clearSearch()
  }
  createEffect(
    () => {
      const request = host.focusRequest
      return request?.pane === 'search'
        ? { serial: request.serial, seed: host.search.seed, include: host.search.includeSeed }
        : null
    },
    request => {
      if (!request) return
      update({
        ...(request.seed ? { query: request.seed } : {}),
        ...(request.include !== null ? { include: request.include, showDetails: true } : {})
      })
    }
  )
  onCleanup(() => clearTimeout(timer))

  const toggle = (path: string) =>
    setCollapsed(collapsed => {
      const next = new Set(collapsed)
      if (!next.delete(path)) next.add(path)
      return next
    })
  const dismiss = (path: string) => setDismissed(dismissed => new Set(dismissed).add(path))
  function open(row: SearchRow, opening?: SidebarOpenOptions) {
    if (row.type === 'file') toggle(row.path)
    else owner.run(() => host.openMatch(row.match, opening))
  }

  /** Replaces what the shown results found, or nothing if they belong to other settings. */
  function replacing(paths: string[]) {
    const query = answered()
    const { operation } = owner.capture()
    const { replacement } = settings
    if (!query || host.search.loading || !paths.length || !operation) return
    return () => operation.run(() => host.replace(query, replacement, paths))
  }
  function replaceFile(path: string) {
    const replace = replacing([path])
    if (replace) owner.run(replace)
  }
  function requestReplaceAll() {
    const paths = shown().map(group => group.path)
    const replace = replacing(paths)
    if (replace)
      owner.confirm({
        title: 'Replace All',
        description: `Replace ${resultCount()} occurrences across ${paths.length} files with “${settings.replacement}”?`,
        confirmLabel: 'Replace',
        run: replace
      })
  }

  async function copyLine({ path, match }: Extract<SearchRow, { type: 'match' }>) {
    const { current } = owner.capture()
    let line: string | undefined = match.preview
    if (match.previewStartColumn !== undefined || match.previewTruncatedEnd) {
      const source = await host.readText(path)
      if (!current()) return
      line = source === null ? undefined : searchSourceLine(source, match.line)
      if (line === undefined) throw new Error('The search result line is no longer available.')
    }
    await writeClipboardText(line)
  }
  function rowMenu(key: string | null) {
    const row = rows().find(row => row.key === key)
    if (!row) return owner.menu([])
    const { path } = row
    const query = answered()
    const show = (opening: SidebarOpenOptions) =>
      row.type === 'match' ? host.openMatch(row.match, opening) : host.openFile(path, opening)
    return owner.menu([
      [
        { label: 'Open', icon: 'file', run: () => show({ preview: false }) },
        {
          label: 'Open to the Side',
          icon: 'columns-2',
          run: () => show({ preview: false, side: true })
        },
        {
          label: 'Reveal in Explorer',
          icon: 'locate-fixed',
          run: () => host.revealInExplorer(path)
        }
      ],
      ...(settings.showReplace
        ? [
            [
              {
                label: 'Replace All in File',
                icon: 'replace-all',
                disabled: !query || host.search.loading,
                run: () => {
                  if (query === answered()) replaceFile(path)
                }
              }
            ]
          ]
        : []),
      [
        { label: 'Copy Path', icon: 'link', run: () => writeClipboardText(path) },
        ...(row.type === 'match'
          ? [{ label: 'Copy Line', icon: 'copy', run: () => copyLine(row) }]
          : []),
        { label: 'Dismiss', icon: 'x', run: () => dismiss(path) }
      ]
    ])
  }

  return {
    settings,
    revision,
    loading: () => host.search.loading,
    error: () => host.search.error,
    rows,
    resultCount,
    fileCount: () => shown().length,
    /** Whether the results are those of the settings, or on their way. */
    searched: () => !!answered() || host.search.loading,
    expanded: (path: string) => !collapsed().has(path),
    update,
    search,
    clear,
    toggle,
    toggleAll: () =>
      setCollapsed(collapsed => new Set(collapsed.size ? [] : shown().map(group => group.path))),
    dismiss,
    open,
    replaceFile,
    requestReplaceAll,
    confirmation: owner.confirmation,
    settle: owner.settle,
    rowMenu
  }
}
