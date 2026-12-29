import {
  vanillaResourcePath,
  parseVanillaResourcePath
} from '@salpland/ide-runtime/vanilla-resource'
import { resolveFileIcon } from '@salpland/ide-runtime/browser/shell'
import { whenSettled } from '~/runtime/settled'
import { vanillaPacks } from '~/shared/vanillaPacks'
import { createEffect, createMemo, createSignal, onCleanup, untrack } from '@solidjs/signals'

import type { CommandBarDependencies } from './serviceContracts'
import {
  commandBarFiles,
  commandBarResults,
  commandBarScope,
  commandBarSearchText,
  joinResults,
  NO_RESULTS,
  resolveCommandBarItems,
  type CommandBarResults
} from '../../app/components/commandBarItems'
import { createFileSearch, type FileSearch } from '../../app/components/fileSearch'
import { displayKeybindParts, resolveActionValue } from '../../app/utils/actions'
import type { WorkbenchCommandBarSnapshot, WorkbenchCommands } from './host'

type CommandBarCommands = Pick<
  WorkbenchCommands,
  | 'setCommandFileSource'
  | 'setCommandFeatureType'
  | 'setCommandQuery'
  | 'setCommandOpen'
  | 'selectCommandItem'
  | 'commandBarAfterClose'
>

/** Adapts the existing session's command sources without creating document owners. */
export function useWorkbenchCommandBar(
  page: CommandBarDependencies,
  onError: (cause: unknown) => void = console.error
) {
  const query = createSignal('')
  const [fileSource, setFileSource] = createSignal<'all' | 'project' | 'vanilla'>('project')
  const [vanillaLoading, setVanillaLoading] = createSignal(false)
  const [vanillaFiles, setVanillaFiles] = createSignal<readonly string[]>([])
  const selectedFeatureTypes = createSignal<readonly string[]>([])
  const featureRefreshing = createSignal(false)
  let featureRequest = 0
  let pendingAction: string | null = null
  let disposed = false
  onCleanup(() => {
    disposed = true
    pendingAction = null
  })
  const safely = (operation: () => unknown) => {
    if (disposed) return
    try {
      const result = operation()
      void Promise.resolve(result).catch(onError)
      return result
    } catch (cause) {
      onError(cause)
    }
  }
  const scope = createMemo(() => commandBarScope(page.command.mode, query[0]()))
  const searchText = createMemo(() => commandBarSearchText(scope(), query[0]()))
  // Prepared when someone searches, and once for each list: a lazy memo would forget it on close.
  let projectSearch: FileSearch | undefined
  const projectFiles = () => {
    const paths = page.command.commandFiles
    if (projectSearch?.paths !== paths) projectSearch = createFileSearch(paths)
    return projectSearch
  }
  const allVanillaFiles = createMemo(() => createFileSearch(vanillaFiles()), { lazy: true })
  // Feature categories and classifier icons both come from file-definition JSON.
  const featureTypes = createMemo(() => [
    ...new Map(
      page.command.featureGroups.map(feature => [
        feature.kind,
        {
          kind: feature.kind,
          label: feature.category,
          icon: resolveFileIcon(feature.seedPath ?? '', null, feature.kind).icon
        }
      ])
    ).values()
  ])
  const selectedTypes = createMemo(() =>
    selectedFeatureTypes[0]().filter(kind => featureTypes().some(type => type.kind === kind))
  )
  // The rows leave out how files look: an icon that arrives must not reset the highlight.
  const results = createMemo((): CommandBarResults => {
    // A closed palette must not follow the files, the caret or anything else.
    if (!page.command.open) return NO_RESULTS
    // Some actions ask the editor itself whether they are available.
    void page.shell.actionContext().actionRevision
    if (scope() === 'files') {
      if (!page.shell.hasProject) return NO_RESULTS
      return joinResults(
        fileSource() === 'vanilla' ? NO_RESULTS : commandBarFiles(projectFiles(), searchText()),
        fileSource() === 'project'
          ? NO_RESULTS
          : commandBarFiles(allVanillaFiles(), searchText(), (item, path) => {
              const resource = parseVanillaResourcePath(path)
              return {
                ...item,
                icon: 'i-mdi-minecraft',
                // It isn't in the project, which decides how files look.
                filePath: undefined,
                description: resource
                  ? `${resource.path} · ${resource.version.version}`
                  : item.description
              }
            })
      )
    }
    return commandBarResults({
      items: resolveCommandBarItems({
        mode: page.command.mode,
        query: query[0](),
        registry: page.shell.ideActions.registry,
        hasProject: page.shell.hasProject,
        dirtyCount: page.shell.dirtyCount,
        features: page.command.featureGroups.filter(
          feature => !selectedTypes().length || selectedTypes().includes(feature.kind)
        ),
        symbols: page.command.commandSymbols,
        workspaceSymbols: page.command.workspaceSymbols
      }),
      resolveAction: action => ({
        title: resolveActionValue(action.title, ''),
        icon: resolveActionValue(action.icon, undefined),
        disabled: resolveActionValue(action.disabled, false)
      }),
      keybindParts: displayKeybindParts
    })
  })
  const loading = createMemo(() =>
    scope() === 'files'
      ? (fileSource() !== 'vanilla' && page.command.commandFilesLoading) ||
        (fileSource() !== 'project' && vanillaLoading())
      : scope() === 'features'
        ? page.shell.hasProject &&
          !page.command.featureGroupsError &&
          (!page.command.featureGroupsReady ||
            featureRefreshing[0]() ||
            page.command.featureGroupsLoading)
        : scope() === 'symbols'
          ? page.command.commandSymbolsLoading
          : scope() === 'workspaceSymbols'
            ? page.command.workspaceSymbolsLoading
            : false
  )
  createEffect(
    () => page.command.open && page.command.mode === 'quickOpen',
    open => {
      let current = true
      if (open) {
        setVanillaLoading(true)
        void (async () => {
          try {
            // Only the release the settings select, as the service resolves it.
            const catalog = await vanillaPacks.installedCatalog()
            const files = catalog
              ? catalog.files.map(file => vanillaResourcePath(catalog.version, file.path))
              : []
            if (current && !disposed) setVanillaFiles(files)
          } catch {
            if (current && !disposed) setVanillaFiles([])
          } finally {
            if (current && !disposed) setVanillaLoading(false)
          }
        })()
      }
      return () => {
        current = false
      }
    }
  )

  // Each open starts a fresh search session.
  const resetSession = () => {
    query[1](() => '')
    setFileSource('project')
    selectedFeatureTypes[1]([])
    pendingAction = null
  }
  createEffect(
    () => page.command.open,
    open => {
      if (open) resetSession()
    }
  )
  {
    let initialized = false
    createEffect(
      () => (scope() === 'workspaceSymbols' && page.command.open ? searchText() : null),
      value => {
        if (!initialized) {
          initialized = true
          return
        }
        if (value === null) return
        const cancel = safely(() => page.command.searchWorkspaceSymbols(value))
        if (typeof cancel === 'function') return () => cancel()
      }
    )
  }

  createEffect(
    () => ({
      active: scope() === 'features' && page.command.open && page.shell.hasProject,
      ready: page.command.featureGroupsReady,
      revision: page.command.featureGroupsRevision
    }),
    ({ active, ready }) => {
      const request = ++featureRequest
      if (!active || !ready) {
        featureRefreshing[1](false)
        return
      }
      featureRefreshing[1](true)
      try {
        void Promise.resolve(page.command.refreshFeatureGroups())
          .catch(onError)
          .finally(() => {
            if (!disposed && request === featureRequest) featureRefreshing[1](false)
          })
      } catch (cause) {
        featureRefreshing[1](false)
        onError(cause)
      }
    }
  )

  const commands: CommandBarCommands = {
    setCommandFileSource(source) {
      if (!disposed && page.command.open && scope() === 'files') setFileSource(source)
    },
    setCommandFeatureType(kind, selected) {
      if (disposed || !page.command.open || scope() !== 'features') return
      if (kind === null) {
        selectedFeatureTypes[1]([])
        return
      }
      if (!featureTypes().some(type => type.kind === kind)) return
      selectedFeatureTypes[1](previous =>
        selected ? [...new Set([...previous, kind])] : previous.filter(value => value !== kind)
      )
    },
    setCommandQuery(value) {
      if (!disposed) query[1](() => value)
    },
    setCommandOpen(open) {
      if (disposed) return
      // A close and reopen in one turn never shows the effect a closed palette, so closing ends
      // the session itself.
      if (!open && page.command.open) untrack(resetSession)
      page.command.open = open
    },
    selectCommandItem(id) {
      if (disposed || !page.command.open) return
      const entry = results().entry(id)
      if (!entry) return
      if (entry.kind === 'action' && resolveActionValue(entry.action.disabled, false)) return
      pendingAction = null
      if (entry.kind === 'file') safely(() => page.command.openFile(entry.path))
      else if (entry.kind === 'feature' && entry.feature.seedPath)
        safely(() => page.command.openFeatureGroup(entry.feature.key, entry.feature.seedPath!))
      else if (entry.kind === 'symbol') safely(() => page.command.openCommandSymbol(entry.symbol))
      else if (entry.kind === 'action') pendingAction = entry.action.id
      page.command.open = false
    },
    commandBarAfterClose() {
      // The Solid dialog calls this after releasing its focus scope. Wait
      // one settle before an action can open a replacement overlay.
      void whenSettled().then(() => {
        const action = pendingAction
        pendingAction = null
        if (!disposed && action && !page.command.open)
          safely(() => page.shell.ideActions.run(action))
      })
    }
  }
  const featureFilters = createMemo(() =>
    scope() === 'features' && page.shell.hasProject
      ? featureTypes().map(type => ({ ...type, selected: selectedTypes().includes(type.kind) }))
      : []
  )
  const state: WorkbenchCommandBarSnapshot = {
    get open() {
      return page.command.open
    },
    get fileSource() {
      return fileSource()
    },
    get mode() {
      return page.command.mode
    },
    get query() {
      return query[0]()
    },
    get scope() {
      return scope()
    },
    get featureTypes() {
      return featureFilters()
    },
    get loading() {
      return loading()
    },
    get error() {
      return scope() === 'features' ? page.command.featureGroupsError : null
    },
    get hasProject() {
      return page.shell.hasProject
    },
    get items() {
      return results()
    },
    get fileIcon() {
      return page.command.resolveProjectFileIcon
    }
  }
  return { state, commands }
}
