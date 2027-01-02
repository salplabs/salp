import { resolveFileIcon } from '@salplabs/ide-runtime/browser/shell'
import type { ProjectCatalogEntry } from '@salplabs/ide-runtime/protocol'
import {
  displayProjectLocation,
  filterCatalogProjects,
  projectOriginIcon,
  selectRecentProjects
} from '~/project/library/libraryCatalog'
import type { FileSearch } from './fileSearch'
import { commandBarScope, commandBarSearchText } from './commandBarText'
import type { FeatureGroupView } from '~/workbench/tabs/featureGroups'
import type { ActionKeybind, ActionRegistry, AppAction } from '../actions/actions'
import { resolveKeybind } from '../actions/keybinds'

export type CommandBarSymbol = {
  name: string
  path: string
  line: number
  column: number
  detail?: string
}

type CommandBarItem =
  | { kind: 'action'; action: AppAction; keybind?: ActionKeybind }
  | { kind: 'file'; path: string; label: string }
  | { kind: 'symbol'; symbol: CommandBarSymbol }
  | { kind: 'feature'; feature: FeatureGroupView }
  | { kind: 'project'; project: ProjectCatalogEntry }

export function resolveCommandBarItems(input: {
  mode?: 'quickOpen' | 'commands'
  query: string
  registry: ActionRegistry
  hasProject: boolean
  dirtyCount: number
  symbols?: CommandBarSymbol[]
  /** Server results for the current `#` query, already ranked. */
  workspaceSymbols?: CommandBarSymbol[]
  features?: readonly FeatureGroupView[]
}): Exclude<CommandBarItem, { kind: 'file' }>[] {
  const scope = commandBarScope(input.mode, input.query)
  const text = commandBarSearchText(scope, input.query)
  const query = text.toLowerCase()

  // No result caps: the palette virtualizes, so every match stays reachable.
  if (scope === 'features') {
    if (!input.hasProject) return []
    return (input.features ?? [])
      .filter(feature =>
        `${feature.label} ${feature.category} ${feature.seedPath ?? ''}`
          .toLowerCase()
          .includes(query)
      )
      .map(feature => ({ kind: 'feature' as const, feature }))
  }

  if (scope === 'workspaceSymbols') {
    return (input.workspaceSymbols ?? []).map(symbol => ({ kind: 'symbol' as const, symbol }))
  }

  if (scope === 'symbols') {
    const symbols = input.symbols ?? []
    const filtered = query
      ? symbols.filter(symbol => {
          const haystack = `${symbol.name} ${symbol.detail ?? ''} ${symbol.path}`.toLowerCase()
          return haystack.includes(query)
        })
      : symbols
    return filtered.map(symbol => ({ kind: 'symbol' as const, symbol }))
  }

  if (scope === 'commands') {
    return input.registry
      .match(text, {
        hasProject: input.hasProject,
        dirtyCount: input.dirtyCount
      })
      .map(({ action }) => ({
        kind: 'action' as const,
        action,
        keybind: resolveKeybind(action)
      }))
  }

  return []
}

export type CommandBarPaletteItem = {
  id: string
  label: string
  prefix?: string
  suffix?: string
  description?: string
  icon: string
  iconColor?: string
  kbds: string[]
  disabled: boolean
  filePath?: string
}

/** What the palette lists. Rows are created when someone looks at them, not for every result. */
export type CommandBarResults = {
  readonly length: number
  at(index: number): CommandBarPaletteItem | undefined
  /** What a row's id stands for, or undefined if it isn't among the results. */
  entry(id: string): CommandBarItem | undefined
}

export const NO_RESULTS: CommandBarResults = {
  length: 0,
  at: () => undefined,
  entry: () => undefined
}

/** Results one after another in a single list. */
export function joinResults(first: CommandBarResults, second: CommandBarResults) {
  if (!first.length) return second
  if (!second.length) return first
  return {
    length: first.length + second.length,
    at: (index: number) =>
      index < first.length ? first.at(index) : second.at(index - first.length),
    entry: (id: string) => first.entry(id) ?? second.entry(id)
  }
}

const FILE_ID = 'file:'

export function commandBarFiles(
  search: FileSearch,
  text: string,
  /** Changes how a row looks, for files that aren't in the project. */
  dress?: (item: CommandBarPaletteItem, path: string) => CommandBarPaletteItem
): CommandBarResults {
  const found = search.find(text)
  const labelOf = (file: number) => {
    const path = search.paths[file]!
    return search.labels?.[file] ?? path.slice(path.lastIndexOf('/') + 1)
  }
  return {
    length: found.length,
    at(index) {
      const file = found[index]
      if (file === undefined) return
      const path = search.paths[file]!
      const item: CommandBarPaletteItem = {
        id: FILE_ID + path,
        label: labelOf(file),
        description: path.slice(0, Math.max(0, path.lastIndexOf('/'))) || undefined,
        icon: 'i-lucide-file',
        kbds: [],
        disabled: false,
        filePath: path
      }
      return dress ? dress(item, path) : item
    },
    entry(id) {
      if (!id.startsWith(FILE_ID)) return
      const path = id.slice(FILE_ID.length)
      const file = found.find(file => path === search.paths[file])
      return file === undefined ? undefined : { kind: 'file', path, label: labelOf(file) }
    }
  }
}

/** The projects that match, the last opened first. */
export function commandBarProjects(projects: readonly ProjectCatalogEntry[], text: string) {
  return selectRecentProjects(filterCatalogProjects([...projects], text), Infinity).map(
    project => ({ kind: 'project' as const, project })
  )
}

/** Commands, symbols, features and projects as palette rows. They are already filtered and in order. */
export function commandBarResults(input: {
  items: Exclude<CommandBarItem, { kind: 'file' }>[]
  resolveAction: (action: AppAction) => { title: string; icon?: string; disabled?: boolean }
  keybindParts?: (keybind: ActionKeybind) => string[]
}): CommandBarResults {
  const rows = input.items.map((entry, index): CommandBarPaletteItem => {
    if (entry.kind === 'feature')
      return {
        id: entry.feature.key,
        label: entry.feature.label,
        suffix: entry.feature.category,
        description: entry.feature.seedPath ?? undefined,
        icon: resolveFileIcon(entry.feature.seedPath ?? '', null, entry.feature.kind).icon,
        kbds: [],
        disabled: false
      }
    if (entry.kind === 'project')
      return {
        id: `project:${entry.project.id}`,
        label: entry.project.name,
        description: displayProjectLocation(entry.project.locationKey) ?? undefined,
        icon: projectOriginIcon(entry.project),
        kbds: [],
        disabled: false
      }
    if (entry.kind === 'symbol') {
      const { symbol } = entry
      return {
        id: `symbol:${symbol.path}:${symbol.line}:${symbol.name}:${index}`,
        label: symbol.name,
        suffix: symbol.detail,
        description: `${symbol.path}:${symbol.line}`,
        icon: 'i-lucide-braces',
        kbds: [],
        disabled: false
      }
    }
    const resolved = input.resolveAction(entry.action)
    return {
      id: `action:${entry.action.id}`,
      label: resolved.title,
      prefix: entry.action.category ? `${entry.action.category}:` : undefined,
      icon: resolved.icon ?? 'i-lucide-zap',
      kbds: (entry.keybind && input.keybindParts?.(entry.keybind)) || [],
      disabled: resolved.disabled ?? false
    }
  })
  return {
    length: rows.length,
    at: index => rows[index],
    entry: id => input.items[rows.findIndex(row => row.id === id)]
  }
}
