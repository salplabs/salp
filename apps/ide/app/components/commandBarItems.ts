import { resolveFileIcon } from '@salpland/ide-runtime/browser/shell'
import { commandBarScope, commandBarSearchText, type CommandBarScope } from './commandBarText'
import type { FeatureGroupView } from '~/shared/featureGroups'
import type { ActionKeybind, ActionRegistry, IdeAction } from '~/utils/actions'
import { resolveKeybind } from '~/utils/actions'

export { commandBarScope, commandBarSearchText, highlightSegments } from './commandBarText'
export type { CommandBarMode, CommandBarScope } from './commandBarText'

export type CommandBarFile = {
  path: string
  label?: string
}

export type CommandBarSymbol = {
  name: string
  path: string
  line: number
  column: number
  detail?: string
}

type CommandBarItem =
  | { kind: 'action'; action: IdeAction; keybind?: ActionKeybind }
  | { kind: 'file'; path: string; label: string }
  | { kind: 'symbol'; symbol: CommandBarSymbol }
  | { kind: 'feature'; feature: FeatureGroupView }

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

type CommandBarPaletteItem = {
  id: string
  label: string
  prefix?: string
  suffix?: string
  description?: string
  icon: string
  iconColor?: string
  kbds?: string[]
  entry: CommandBarItem
}

type CommandBarPaletteGroup = {
  id: string
  label: string
  ignoreFilter: true
  items: CommandBarPaletteItem[]
}

const SCOPE_LABELS: Record<CommandBarScope, string> = {
  files: 'Files',
  symbols: 'Symbols in file',
  workspaceSymbols: 'Project symbols',
  features: 'Features',
  commands: 'Commands'
}

function splitPath(path: string): { name: string; directory: string } {
  const index = path.lastIndexOf('/')
  return index < 0
    ? { name: path, directory: '' }
    : { name: path.slice(index + 1), directory: path.slice(0, index) }
}

function filePaletteItem(entry: Extract<CommandBarItem, { kind: 'file' }>): CommandBarPaletteItem {
  const { name, directory } = splitPath(entry.path)
  return {
    id: `file:${entry.path}`,
    label: entry.label === entry.path ? name : entry.label,
    description: directory || undefined,
    icon: 'i-lucide-file',
    entry
  }
}

type CommandBarFileIndex = Array<{ searchText: string; item: CommandBarPaletteItem }>

/** Retain normalized search text and row metadata until the file list changes. */
export function createCommandBarFileIndex(files: readonly CommandBarFile[]): CommandBarFileIndex {
  return files.map(file => ({
    searchText: `${file.path} ${file.label ?? ''}`.toLowerCase(),
    item: filePaletteItem({ kind: 'file', path: file.path, label: file.label ?? file.path })
  }))
}

export function commandBarFileGroups(
  index: CommandBarFileIndex,
  text: string
): CommandBarPaletteGroup[] {
  const query = text.trim().toLowerCase()
  const items: CommandBarPaletteItem[] = []
  for (const entry of index) {
    if (!query || entry.searchText.includes(query)) items.push(entry.item)
  }
  return items.length ? [{ id: 'files', label: SCOPE_LABELS.files, ignoreFilter: true, items }] : []
}

/**
 * Maps resolved command bar items into renderer-neutral palette groups.
 * Filtering already happened in `resolveCommandBarItems`, so groups opt out of Fuse.
 */
export function commandBarGroups(input: {
  scope: CommandBarScope
  items: Exclude<CommandBarItem, { kind: 'file' }>[]
  resolveAction: (action: IdeAction) => { title: string; icon?: string }
  keybindParts?: (keybind: ActionKeybind) => string[]
}): CommandBarPaletteGroup[] {
  const items = input.items.map((entry, index): CommandBarPaletteItem => {
    if (entry.kind === 'feature')
      return {
        id: entry.feature.key,
        label: entry.feature.label,
        suffix: entry.feature.category,
        description: entry.feature.seedPath ?? undefined,
        icon: resolveFileIcon(entry.feature.seedPath ?? '', null, entry.feature.kind).icon,
        entry
      }
    if (entry.kind === 'symbol') {
      const { symbol } = entry
      return {
        id: `symbol:${symbol.path}:${symbol.line}:${symbol.name}:${index}`,
        label: symbol.name,
        suffix: symbol.detail,
        description: `${symbol.path}:${symbol.line}`,
        icon: 'i-lucide-braces',
        entry
      }
    }
    const resolved = input.resolveAction(entry.action)
    return {
      id: `action:${entry.action.id}`,
      label: resolved.title,
      prefix: entry.action.category ? `${entry.action.category}:` : undefined,
      icon: resolved.icon ?? 'i-lucide-zap',
      kbds: entry.keybind && input.keybindParts ? input.keybindParts(entry.keybind) : undefined,
      entry
    }
  })
  if (items.length === 0) return []
  return [{ id: input.scope, label: SCOPE_LABELS[input.scope], ignoreFilter: true, items }]
}
