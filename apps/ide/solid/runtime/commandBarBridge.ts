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
  commandBarFileGroups,
  commandBarGroups,
  commandBarScope,
  commandBarSearchText,
  createCommandBarFileIndex,
  resolveCommandBarItems
} from '../../app/components/commandBarItems'
import { displayKeybindParts, resolveActionValue } from '../../app/utils/actions'
import { createFileIcons } from './fileIcons'
import type { WorkbenchCommandBarSnapshot, WorkbenchCommands } from './host'

type CommandBarCommands = Pick<
  WorkbenchCommands,
  | 'setCommandFileSource'
  | 'setCommandFeatureType'
  | 'setCommandQuery'
  | 'setCommandOpen'
  | 'selectCommandItem'
  | 'commandBarAfterClose'
  | 'requestCommandFileIcon'
>

/** Adapts the existing session's command sources without creating document owners. */
export function useWorkbenchCommandBar(
  page: CommandBarDependencies,
  onError: (cause: unknown) => void = console.error
) {
  const query = createSignal('')
  const [fileSource, setFileSource] = createSignal<'all' | 'project' | 'vanilla'>('project')
  const [vanillaLoading, setVanillaLoading] = createSignal(false)
  const [vanillaFiles, setVanillaFiles] = createSignal<Array<{ path: string; label: string }>>([])
  const selectedFeatureTypes = createSignal<readonly string[]>([])
  const featureRefreshing = createSignal(false)
  let featureRequest = 0
  let pendingAction: string | null = null
  let disposed = false
  const emptyItems: WorkbenchCommandBarSnapshot['items'] = []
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
  const fileIndex = createMemo(() => createCommandBarFileIndex(page.command.commandFiles))
  const vanillaIndex = createMemo(() => createCommandBarFileIndex(vanillaFiles()))
  const knownFiles = createMemo(() => new Set(page.command.commandFiles.map(file => file.path)))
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
  const groups = createMemo(() => {
    // A closed palette must not follow the files, the caret or anything else.
    if (!page.command.open) return []
    void page.command.revision
    if (scope() === 'files') {
      if (!page.shell.hasProject) return []
      return [
        ...(fileSource() !== 'vanilla' ? commandBarFileGroups(fileIndex(), searchText()) : []),
        ...(fileSource() !== 'project'
          ? commandBarFileGroups(vanillaIndex(), searchText()).map(group => ({
              ...group,
              id: 'vanilla',
              label: 'Vanilla files',
              items: group.items.map(item => {
                const resource =
                  item.entry.kind === 'file' ? parseVanillaResourcePath(item.entry.path) : null
                return {
                  ...item,
                  icon: 'i-mdi-minecraft',
                  description: resource
                    ? `${resource.path} · ${resource.version.version}`
                    : item.description
                }
              })
            }))
          : [])
      ]
    }
    return commandBarGroups({
      scope: scope(),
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
        icon: resolveActionValue(action.icon, undefined)
      }),
      keybindParts: displayKeybindParts
    })
  })
  const entries = createMemo(
    () => new Map(groups().flatMap(group => group.items.map(item => [item.id, item] as const)))
  )
  // Keep rows separate from icon appearance: classification updates must not
  // reset the Solid palette's selection or regenerate the complete file list.
  const items = createMemo(() =>
    groups().flatMap(group =>
      group.items.map(item => ({
        id: item.id,
        label: item.label,
        prefix: item.prefix,
        suffix: item.suffix,
        description: item.description,
        icon: item.icon,
        iconColor: item.iconColor,
        kbds: item.kbds ?? [],
        disabled:
          item.entry.kind === 'action' && resolveActionValue(item.entry.action.disabled, false),
        filePath: item.entry.kind === 'file' ? item.entry.path : undefined
      }))
    )
  )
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
  const fileIcons = createFileIcons(
    path => {
      const { icon, color } = page.command.resolveProjectFileIcon(path)
      return { icon, color }
    },
    path => page.command.open && scope() === 'files' && knownFiles().has(path)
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
              ? catalog.files.map(file => ({
                  path: vanillaResourcePath(catalog.version, file.path),
                  label: file.path.split('/').pop()!
                }))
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
    fileIcons.clear()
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
    requestCommandFileIcon(path) {
      if (!disposed && page.command.open && knownFiles().has(path)) fileIcons.request(path)
    },
    selectCommandItem(id) {
      if (disposed || !page.command.open) return
      const item = entries().get(id)
      if (!item) return
      const entry = item.entry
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
  const snapshot = createMemo<WorkbenchCommandBarSnapshot>(() => ({
    open: page.command.open,
    fileSource: fileSource(),
    mode: page.command.mode,
    query: query[0](),
    scope: scope(),
    featureTypes:
      scope() === 'features' && page.shell.hasProject
        ? featureTypes().map(type => ({ ...type, selected: selectedTypes().includes(type.kind) }))
        : [],
    loading: loading(),
    error: scope() === 'features' ? page.command.featureGroupsError : null,
    hasProject: page.shell.hasProject,
    items: page.command.open ? items() : emptyItems,
    fileIcons: fileIcons.icons()
  }))
  return { snapshot, commands }
}
