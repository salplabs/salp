import { createEffect, createMemo, createSignal, onCleanup, untrack } from '@solidjs/signals'
import type { ProjectSearchQuery } from '@salpland/ide-runtime/protocol'
import {
  groupSearchMatches,
  parseGlobList,
  searchMatchKey,
  searchSourceLine
} from '~/utils/searchResults'
import type {
  SearchPanelCommands,
  SearchPanelSnapshot,
  SearchRow,
  SearchSettings
} from '../../panels/contracts'
import { usePanelOwner, type PanelDependencies } from './owner'
import { writeClipboardText } from '@salpland/ui'

export function useSearchPanel(options: PanelDependencies) {
  const host = options.host,
    owner = usePanelOwner(options)
  type Confirmation = {
    token: number
    query: ProjectSearchQuery
    replacement: string
    paths: string[]
    count: number
    admission: ReturnType<typeof owner.capture>
  }
  let settings: SearchSettings = {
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
  let collapsed = new Set<string>(),
    dismissed = new Set<string>(),
    pendingQuery: ProjectSearchQuery | null = null,
    lastQuery: ProjectSearchQuery | null = null,
    confirmation: Confirmation | null = null
  const [read, publish] = createSignal({
    settings,
    collapsed,
    dismissed,
    lastQuery,
    confirmation
  } as {
    settings: SearchSettings
    collapsed: Set<string>
    dismissed: Set<string>
    lastQuery: ProjectSearchQuery | null
    confirmation: Confirmation | null
  })
  const changed = () => publish({ settings, collapsed, dismissed, lastQuery, confirmation })
  let timer: ReturnType<typeof setTimeout> | undefined,
    serial = 0
  const allGroups = createMemo(() => groupSearchMatches(host.search.matches))
  const currentGroups = () => allGroups().filter(group => !dismissed.has(group.path))
  const groups = createMemo(() => {
    const activeDismissed = read().dismissed
    const source = allGroups()
    return activeDismissed.size ? source.filter(group => !activeDismissed.has(group.path)) : source
  })
  const projectRows = (
    groups: ReturnType<typeof currentGroups>,
    collapsed: Set<string>
  ): SearchRow[] => {
    const list: SearchRow[] = []
    for (const group of groups) {
      const isCollapsed = collapsed.has(group.path)
      list.push({
        type: 'file',
        key: `f:${group.path}`,
        path: group.path,
        count: group.matches.length,
        expanded: !isCollapsed
      })
      if (!isCollapsed) {
        for (const match of group.matches) {
          list.push({
            type: 'match',
            key: `m:${searchMatchKey(match)}`,
            match: { ...match }
          })
        }
      }
    }
    return list
  }
  const rows = createMemo(() => projectRows(groups(), read().collapsed))
  const findRow = (key: string | null): SearchRow | undefined => {
    if (!key) return undefined
    if (key.startsWith('f:')) {
      const path = key.slice(2)
      const group = currentGroups().find(item => item.path === path)
      if (!group) return undefined
      return {
        type: 'file',
        key,
        path: group.path,
        count: group.matches.length,
        expanded: !collapsed.has(group.path)
      }
    }
    if (key.startsWith('m:')) {
      const matchKey = key.slice(2)
      for (const group of currentGroups()) {
        if (collapsed.has(group.path)) continue
        for (const match of group.matches) {
          if (searchMatchKey(match) === matchKey) {
            return { type: 'match', key, match: { ...match } }
          }
        }
      }
    }
    return undefined
  }
  function invalidateResults() {
    pendingQuery = null
    lastQuery = null
    confirmation = null
  }
  function search() {
    clearTimeout(timer)
    timer = undefined
    if (owner.disposed) return
    dismissed = new Set()
    collapsed = new Set()
    invalidateResults()
    if (!settings.query) {
      changed()
      host.clearSearch()
      return
    }
    const query: ProjectSearchQuery = {
      pattern: settings.query,
      caseSensitive: settings.caseSensitive,
      wholeWord: settings.wholeWord,
      regex: settings.regex,
      includeGlobs: parseGlobList(settings.include),
      excludeGlobs: parseGlobList(settings.exclude)
    }
    pendingQuery = query
    changed()
    owner.run(async () => {
      await host.find(query)
      if (pendingQuery !== query || owner.disposed) return
      pendingQuery = null
      lastQuery = query
      changed()
    })
  }
  function update(value: Partial<SearchSettings>, schedule = true) {
    if (owner.disposed) return
    const before = settings
    settings = { ...settings, ...value }
    if (
      !schedule ||
      !(['query', 'caseSensitive', 'wholeWord', 'regex', 'include', 'exclude'] as const).some(
        key => before[key] !== settings[key]
      )
    )
      return changed()
    invalidateResults()
    changed()
    clearTimeout(timer)
    const admission = owner.capture()
    timer = setTimeout(() => {
      if (admission.current()) search()
    }, 280)
  }
  createEffect(
    owner.revision[0],
    () => {
      clearTimeout(timer)
      invalidateResults()
      collapsed = new Set()
      dismissed = new Set()
      changed()
    },
    { defer: true }
  )
  createEffect(
    () => ({
      serial: host.focusRequest?.serial,
      pane: host.focusRequest?.pane,
      seed: host.search.seed,
      include: host.search.includeSeed
    }),
    request => {
      if (request.pane !== 'search') return
      update({
        ...(request.seed ? { query: request.seed } : {}),
        ...(request.include !== null ? { include: request.include, showDetails: true } : {})
      })
    }
  )
  onCleanup(() => clearTimeout(timer))
  const toggle = (path: string) => {
    collapsed = new Set(collapsed)
    if (collapsed.has(path)) collapsed.delete(path)
    else collapsed.add(path)
    changed()
  }
  const replaceFile = (path: string) => {
    const admission = owner.capture(),
      query = lastQuery,
      replacement = settings.replacement
    if (
      !query ||
      host.search.loading ||
      !currentGroups().some(group => group.path === path) ||
      !admission.operation
    )
      return
    owner.run(() => admission.operation!.run(() => host.replace(query, replacement, [path])))
  }
  const open: SearchPanelCommands['open'] = (key, opening) => {
    const row = findRow(key)
    if (!row) return
    if (row.type === 'file') toggle(row.path)
    else owner.run(() => host.openMatch(row.match, opening))
  }
  const commands: SearchPanelCommands = {
    update,
    restore(value) {
      if (owner.disposed) return
      clearTimeout(timer)
      timer = undefined
      update(value, false)
      invalidateResults()
      changed()
      host.clearSearch()
    },
    search,
    clear() {
      update({ query: '', replacement: '' }, false)
      search()
    },
    collapseAll() {
      collapsed = collapsed.size ? new Set() : new Set(currentGroups().map(group => group.path))
      changed()
    },
    toggle,
    dismiss(path) {
      dismissed = new Set([...dismissed, path])
      changed()
    },
    open,
    replaceFile,
    requestReplaceAll() {
      const groups = currentGroups()
      if (owner.disposed || host.search.loading || !lastQuery || !groups.length) return
      confirmation = {
        token: ++serial,
        query: { ...lastQuery },
        replacement: settings.replacement,
        paths: groups.map(group => group.path),
        count: groups.reduce((sum, group) => sum + group.matches.length, 0),
        admission: owner.capture()
      }
      changed()
    },
    async settleReplace(token, confirmed) {
      const pending = confirmation
      if (!pending || pending.token !== token) return
      confirmation = null
      changed()
      if (!confirmed || !pending.admission.current() || !pending.admission.operation) return
      await pending.admission.operation
        .run(() => host.replace(pending.query, pending.replacement, pending.paths))
        .catch(owner.report)
    },
    prepareMenu(key) {
      const row = findRow(key)
      if (!row) return owner.menu([])
      const query = lastQuery
      const path = row.type === 'file' ? row.path : row.match.path
      return owner.menu([
        [
          {
            label: 'Open',
            icon: 'file',
            run: () =>
              row.type === 'match'
                ? host.openMatch(row.match, { preview: false })
                : host.openFile(path, { preview: false })
          },
          {
            label: 'Open to the Side',
            icon: 'columns-2',
            run: () =>
              row.type === 'match'
                ? host.openMatch(row.match, { preview: false, side: true })
                : host.openFile(path, { preview: false, side: true })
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
                    if (query === lastQuery) replaceFile(path)
                  }
                }
              ]
            ]
          : []),
        [
          { label: 'Copy Path', icon: 'link', run: () => writeClipboardText(path) },
          ...(row.type === 'match'
            ? [
                {
                  label: 'Copy Line',
                  icon: 'copy',
                  run: async () => {
                    const admission = owner.capture()
                    let line: string | undefined = row.match.preview
                    if (
                      row.match.previewStartColumn !== undefined ||
                      row.match.previewTruncatedEnd
                    ) {
                      const source = await host.readText(path)
                      if (!admission.current()) return
                      line = source === null ? undefined : searchSourceLine(source, row.match.line)
                      if (line === undefined)
                        throw new Error('The search result line is no longer available.')
                    }
                    await writeClipboardText(line)
                  }
                }
              ]
            : []),
          { label: 'Dismiss', icon: 'x', run: () => commands.dismiss(path) }
        ]
      ])
    },
    runMenu: owner.runMenu
  }
  const resultCount = createMemo(() =>
    groups().reduce((sum, group) => sum + group.matches.length, 0)
  )
  const replacement = createMemo<SearchPanelSnapshot['confirmReplace']>(() => {
    const { confirmation } = read()
    return confirmation
      ? {
          token: confirmation.token,
          count: confirmation.count,
          files: confirmation.paths.length,
          replacement: confirmation.replacement
        }
      : null
  })
  const state: SearchPanelSnapshot = {
    get query() {
      return read().settings.query
    },
    get replacement() {
      return read().settings.replacement
    },
    get include() {
      return read().settings.include
    },
    get exclude() {
      return read().settings.exclude
    },
    get caseSensitive() {
      return read().settings.caseSensitive
    },
    get wholeWord() {
      return read().settings.wholeWord
    },
    get regex() {
      return read().settings.regex
    },
    get showReplace() {
      return read().settings.showReplace
    },
    get showDetails() {
      return read().settings.showDetails
    },
    get revision() {
      return owner.revision[0]()
    },
    get loading() {
      return host.search.loading
    },
    get error() {
      return host.search.error
    },
    get rows() {
      return rows()
    },
    get resultCount() {
      return resultCount()
    },
    get fileCount() {
      return groups().length
    },
    get searched() {
      return !!read().lastQuery || host.search.loading
    },
    get confirmReplace() {
      return replacement()
    }
  }
  // Commands consume the accepted search intent even before native UI publication.
  return {
    state,
    commands: Object.fromEntries(
      Object.entries(commands).map(([name, command]) => [
        name,
        (...args: unknown[]) => untrack(() => Reflect.apply(command, commands, args))
      ])
    ) as SearchPanelCommands
  }
}
