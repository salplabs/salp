import {
  vanillaResourcePath,
  parseVanillaResourcePath
} from '@salplabs/ide-runtime/vanilla-resource'
import { resolveFileIcon } from '@salplabs/ide-runtime/browser/shell'
import { whenSettled } from '~/shared/settled'
import { vanillaPacks } from '~/vanillaPacks'
import { createEffect, createMemo, createSignal, onCleanup } from '@solidjs/signals'

import type { Accessor } from '@solidjs/signals'
import type { FileIconAppearance, ProjectCatalogEntry } from '@salplabs/ide-runtime/protocol'
import type { CommandBarSymbol } from './commandBarItems'
import { commandBarScope, commandBarSearchText, type CommandBarMode } from './commandBarText'
import type { ActionRegistry } from '../actions/actions'
import {
  commandBarFiles,
  commandBarProjects,
  commandBarResults,
  joinResults,
  NO_RESULTS,
  resolveCommandBarItems,
  type CommandBarResults
} from './commandBarItems'
import { createFileSearch, type FileSearch } from './fileSearch'
import { resolveActionValue } from '../actions/actions'
import { displayKeybindParts } from '../actions/keybinds'

export type CommandBarDependencies = {
  shell: {
    readonly hasProject: Accessor<boolean>
    readonly dirtyCount: Accessor<number>
    readonly appActions: { readonly registry: ActionRegistry; run(id: string): unknown }
    actionContext(): { readonly actionRevision?: number }
  }
  library: {
    readonly visible: Accessor<boolean>
    readonly workspace: { readonly catalogProjects: Accessor<ProjectCatalogEntry[]> }
    openRecent(id: string): unknown
  }
  command: {
    open: Accessor<boolean>
    mode: Accessor<CommandBarMode>
    setOpen(value: boolean): void
    setMode(value: CommandBarMode): void
    features: {
      readonly groups: Accessor<
        readonly import('~/workbench/tabs/featureGroups').FeatureGroupView[]
      >
      readonly ready: Accessor<boolean>
      readonly revision: Accessor<string>
      readonly loading: Accessor<boolean>
      readonly error: Accessor<string | null>
      refresh(): unknown
    }
    openFeatureGroup(key: string, path: string): unknown
    search: {
      readonly commandFiles: Accessor<readonly string[]>
      readonly commandFilesLoading: Accessor<boolean>
      readonly commandSymbols: Accessor<CommandBarSymbol[]>
      readonly commandSymbolsLoading: Accessor<boolean>
      readonly workspaceSymbols: Accessor<CommandBarSymbol[]>
      readonly workspaceSymbolsLoading: Accessor<boolean>
      searchWorkspaceSymbols(query: string): unknown
      openCommandSymbol(symbol: CommandBarSymbol): unknown
    }
    resolveProjectFileIcon(path: string): FileIconAppearance
    openFile(path: string): unknown
  }
}

type Model = ReturnType<typeof createCommandBar>
/** Views and fixtures only need the callable part of each accessor. */
export type CommandBar = {
  [K in keyof Model]: (...args: Parameters<Model[K]>) => ReturnType<Model[K]>
}

/** What Quick Open and the Command Palette show and do. */
export function createCommandBar(
  page: CommandBarDependencies,
  onError: (cause: unknown) => void = console.error
) {
  const { features: featureProject, search } = page.command
  const [query, setQuery] = createSignal('')
  const [fileSource, setFileSource] = createSignal<'all' | 'project' | 'vanilla'>('project')
  const [vanillaLoading, setVanillaLoading] = createSignal(false)
  const [vanillaFiles, setVanillaFiles] = createSignal<readonly string[]>([])
  const [chosenTypes, setChosenTypes] = createSignal<readonly string[]>([])
  const [featureRefreshing, setFeatureRefreshing] = createSignal(false)
  let featureRequest = 0
  /** Opens or runs what was chosen, once the palette has closed. */
  let choice: (() => unknown) | null = null
  let disposed = false
  onCleanup(() => {
    disposed = true
    choice = null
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
  const scope = createMemo(() =>
    commandBarScope(page.command.mode(), query(), page.library.visible())
  )
  const searchText = createMemo(() => commandBarSearchText(scope(), query()))
  // Prepared when someone searches, and once for each list: a lazy memo would forget it on close.
  let projectSearch: FileSearch | undefined
  const projectFiles = () => {
    const paths = search.commandFiles()
    if (projectSearch?.paths !== paths) projectSearch = createFileSearch(paths)
    return projectSearch
  }
  const allVanillaFiles = createMemo(() => createFileSearch(vanillaFiles()), { lazy: true })
  // Feature categories and classifier icons both come from file-definition JSON. Only the feature
  // search asks for them, so a list of thousands costs the other searches nothing.
  const featureTypes = createMemo(
    () => {
      // The last feature of a kind stands for it.
      const kinds = new Map(featureProject.groups().map(feature => [feature.kind, feature]))
      return Array.from(kinds, ([kind, feature]) => ({
        kind,
        label: feature.category,
        icon: resolveFileIcon(feature.seedPath ?? '', null, kind).icon
      }))
    },
    { lazy: true }
  )
  const selectedTypes = createMemo(
    () => {
      const chosen = chosenTypes()
      return chosen.length
        ? chosen.filter(kind => featureTypes().some(type => type.kind === kind))
        : chosen
    },
    { lazy: true }
  )
  // The rows leave out how files look: an icon that arrives must not reset the highlight.
  const results = createMemo((): CommandBarResults => {
    // A closed palette must not follow the files, the caret or anything else.
    if (!page.command.open()) return NO_RESULTS
    // Some actions ask the editor itself whether they are available.
    void page.shell.actionContext().actionRevision
    if (scope() === 'files') {
      if (!page.shell.hasProject()) return NO_RESULTS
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
      items:
        scope() === 'projects'
          ? commandBarProjects(page.library.workspace.catalogProjects(), searchText())
          : resolveCommandBarItems({
              mode: page.command.mode(),
              query: query(),
              registry: page.shell.appActions.registry,
              hasProject: page.shell.hasProject(),
              dirtyCount: page.shell.dirtyCount(),
              get features() {
                const kinds = selectedTypes()
                const features = featureProject.groups()
                return kinds.length ? features.filter(({ kind }) => kinds.includes(kind)) : features
              },
              symbols: search.commandSymbols(),
              workspaceSymbols: search.workspaceSymbols()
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
      ? (fileSource() !== 'vanilla' && search.commandFilesLoading()) ||
        (fileSource() !== 'project' && vanillaLoading())
      : scope() === 'features'
        ? page.shell.hasProject() &&
          !featureProject.error() &&
          (!featureProject.ready() || featureRefreshing() || featureProject.loading())
        : scope() === 'symbols'
          ? search.commandSymbolsLoading()
          : scope() === 'workspaceSymbols'
            ? search.workspaceSymbolsLoading()
            : false
  )
  createEffect(
    () => page.command.open() && page.command.mode() === 'quickOpen' && fileSource() !== 'project',
    wanted => {
      let current = true
      if (wanted) {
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
    setQuery('')
    setFileSource('project')
    setChosenTypes([])
  }
  createEffect(
    () => page.command.open(),
    open => {
      if (open) resetSession()
    }
  )
  {
    let initialized = false
    createEffect(
      () => (scope() === 'workspaceSymbols' && page.command.open() ? searchText() : null),
      value => {
        if (!initialized) {
          initialized = true
          return
        }
        if (value === null) return
        const cancel = safely(() => search.searchWorkspaceSymbols(value))
        if (typeof cancel === 'function') return () => cancel()
      }
    )
  }

  createEffect(
    () => ({
      active: scope() === 'features' && page.command.open() && page.shell.hasProject(),
      ready: featureProject.ready(),
      revision: featureProject.revision()
    }),
    ({ active, ready }) => {
      const request = ++featureRequest
      if (!active || !ready) {
        setFeatureRefreshing(false)
        return
      }
      setFeatureRefreshing(true)
      try {
        void Promise.resolve(featureProject.refresh())
          .catch(onError)
          .finally(() => {
            if (!disposed && request === featureRequest) setFeatureRefreshing(false)
          })
      } catch (cause) {
        setFeatureRefreshing(false)
        onError(cause)
      }
    }
  )

  const featureFilters = createMemo(() =>
    scope() === 'features' && page.shell.hasProject()
      ? featureTypes().map(type => ({ ...type, selected: selectedTypes().includes(type.kind) }))
      : []
  )

  return {
    open: page.command.open,
    mode: page.command.mode,
    query,
    scope,
    loading,
    error: () => (scope() === 'features' ? featureProject.error() : null),
    hasProject: page.shell.hasProject,
    items: results,
    fileSource,
    featureTypes: featureFilters,
    /** How a project file looks. Reactive, so only the rows that read it follow a change. */
    fileIcon: (path: string) => page.command.resolveProjectFileIcon(path),
    show(mode: 'commands' | 'quickOpen') {
      if (disposed) return
      page.command.setMode(mode)
      choice = null
      page.command.setOpen(true)
    },
    /** Also called right after `select`, whose choice still has to run. */
    close() {
      if (disposed) return
      // A close and reopen in one turn never shows the effect a closed palette, so closing ends
      // the session itself.
      if (page.command.open()) resetSession()
      page.command.setOpen(false)
    },
    setQuery(value: string) {
      if (!disposed) setQuery(value)
    },
    setFileSource(source: 'all' | 'project' | 'vanilla') {
      if (!disposed && page.command.open() && scope() === 'files') setFileSource(source)
    },
    /** Shows the features of one more type or no longer; `null` shows all of them. */
    setFeatureType(kind: string | null, selected: boolean) {
      if (disposed || !page.command.open() || scope() !== 'features') return
      if (kind === null) setChosenTypes([])
      else if (featureTypes().some(type => type.kind === kind))
        setChosenTypes(previous =>
          selected ? [...new Set([...previous, kind])] : previous.filter(value => value !== kind)
        )
    },
    select(id: string) {
      if (disposed || !page.command.open()) return
      const entry = results().entry(id)
      if (!entry) return
      if (entry.kind === 'action' && resolveActionValue(entry.action.disabled, false)) return
      choice = null
      if (entry.kind === 'file') choice = () => page.command.openFile(entry.path)
      else if (entry.kind === 'symbol') choice = () => search.openCommandSymbol(entry.symbol)
      else if (entry.kind === 'project') choice = () => page.library.openRecent(entry.project.id)
      else if (entry.kind === 'action') choice = () => page.shell.appActions.run(entry.action.id)
      else if (entry.feature.seedPath) {
        const { key, seedPath } = entry.feature
        choice = () => page.command.openFeatureGroup(key, seedPath)
      }
      page.command.setOpen(false)
    },
    /**
     * The palette gave the focus back. Only now can an opening tell where the user is, and it may
     * open another window, so it runs one settle later.
     */
    afterClose() {
      void whenSettled().then(() => {
        const run = choice
        choice = null
        if (run && !disposed && !page.command.open()) safely(run)
      })
    }
  }
}
