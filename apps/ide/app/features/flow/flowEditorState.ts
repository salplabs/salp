import type { EditorPanelLayoutState } from '~/workbench/panels/editorPanels'
import type { FlowComponentCategory, FlowLayout, FlowDraftNode } from '@salpland/editor-flow'
import { flowPanelLayoutState } from './flowPanels'

const FLOW_LIBRARY_SECTIONS = [
  'components',
  'built-in-events',
  'event-responses',
  'filters',
  'graph-nodes'
] as const

export type FlowLibrarySection = (typeof FLOW_LIBRARY_SECTIONS)[number]
type FlowComponentLibraryFilter = 'all' | 'favorites' | 'recent'

type FlowLayoutDraft = {
  key: string
  layout: FlowLayout
}

/**
 * Complete pane-local state owned by the Flow Editor.
 *
 * Keeping this shape beside the feature prevents the workbench action adapter
 * from silently dropping editor state when a pane emits an update.
 */
export type FlowEditorViewState = {
  selectedNodeId: string | null
  selectedNodeIds: string[]
  viewport: FlowLayout['viewport']
  panelLayout: EditorPanelLayoutState
  librarySections: Record<FlowLibrarySection, boolean>
  componentCategorySections: Record<FlowComponentCategory, boolean>
  flowComponentFavorites: string[]
  flowRecentComponents: string[]
  flowComponentFilter: FlowComponentLibraryFilter
  flowLibraryQuery: string
  flowMinimapVisible: boolean
  flowSnapToGrid: boolean
  flowDraftNodes: FlowDraftNode[]
  flowLayoutPending: boolean
  flowLayoutDraft: FlowLayoutDraft | null
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value))
}

function readStringList(value: unknown): string[] {
  return Array.isArray(value)
    ? [...new Set(value.filter((entry): entry is string => typeof entry === 'string'))]
    : []
}

function readViewport(value: unknown): FlowLayout['viewport'] {
  const viewport = isRecord(value) ? value : {}
  return {
    x: typeof viewport.x === 'number' && Number.isFinite(viewport.x) ? viewport.x : 0,
    y: typeof viewport.y === 'number' && Number.isFinite(viewport.y) ? viewport.y : 0,
    scale:
      typeof viewport.scale === 'number' && Number.isFinite(viewport.scale) && viewport.scale > 0
        ? viewport.scale
        : 1
  }
}

function readSectionState<T extends string>(
  value: unknown,
  defaults: Record<T, boolean>
): Record<T, boolean> {
  const source = isRecord(value) ? value : {}
  return Object.fromEntries(
    Object.entries(defaults).map(([key, fallback]) => [
      key,
      typeof source[key] === 'boolean' ? source[key] : fallback
    ])
  ) as Record<T, boolean>
}

function readDraftNodes(value: unknown): FlowDraftNode[] {
  if (!Array.isArray(value)) return []
  return value.filter((entry): entry is FlowDraftNode => {
    if (!isRecord(entry)) return false
    return (
      typeof entry.id === 'string' &&
      typeof entry.name === 'string' &&
      typeof entry.label === 'string' &&
      Object.prototype.hasOwnProperty.call(entry, 'value')
    )
  })
}

function readLayoutDraft(value: unknown): FlowLayoutDraft | null {
  if (!isRecord(value) || typeof value.key !== 'string' || !isRecord(value.layout)) return null
  const layout = value.layout
  if (!isRecord(layout.nodes) || !isRecord(layout.groups)) return null
  return {
    key: value.key,
    layout: {
      viewport: readViewport(layout.viewport),
      nodes: layout.nodes as FlowLayout['nodes'],
      groups: layout.groups as FlowLayout['groups'],
      ...(isRecord(layout.collapsedNodes)
        ? { collapsedNodes: layout.collapsedNodes as Record<string, boolean> }
        : {}),
      ...(Array.isArray(layout.draftNodes) ? { draftNodes: readDraftNodes(layout.draftNodes) } : {})
    }
  }
}

export function flowEditorViewState(value?: Record<string, unknown> | null): FlowEditorViewState {
  const source = value ?? {}
  const selectedNodeId = typeof source.selectedNodeId === 'string' ? source.selectedNodeId : null
  const selectedNodeIds = readStringList(source.selectedNodeIds)
  if (selectedNodeId && !selectedNodeIds.includes(selectedNodeId))
    selectedNodeIds.unshift(selectedNodeId)

  const componentFilter = source.flowComponentFilter
  return {
    selectedNodeId,
    selectedNodeIds,
    viewport: readViewport(source.viewport),
    panelLayout: flowPanelLayoutState(
      source.panelLayout as Partial<EditorPanelLayoutState> | undefined
    ),
    librarySections: readSectionState(source.librarySections, {
      components: false,
      'built-in-events': false,
      'event-responses': false,
      filters: true,
      'graph-nodes': false
    }),
    componentCategorySections: readSectionState(source.componentCategorySections, {
      navigation: true,
      behavior: true,
      components: true
    }),
    flowComponentFavorites: readStringList(source.flowComponentFavorites),
    flowRecentComponents: readStringList(source.flowRecentComponents).slice(0, 8),
    flowComponentFilter:
      componentFilter === 'favorites' || componentFilter === 'recent' ? componentFilter : 'all',
    flowLibraryQuery: typeof source.flowLibraryQuery === 'string' ? source.flowLibraryQuery : '',
    flowMinimapVisible: source.flowMinimapVisible !== false,
    flowSnapToGrid: source.flowSnapToGrid !== false,
    flowDraftNodes: readDraftNodes(source.flowDraftNodes),
    flowLayoutPending: source.flowLayoutPending === true,
    flowLayoutDraft: readLayoutDraft(source.flowLayoutDraft)
  }
}

/** Merge a Flow update without deleting unrelated host-owned view-state keys. */
export function writeFlowEditorViewState(
  target: Record<string, unknown>,
  value: FlowEditorViewState
): void {
  Object.assign(target, {
    ...value,
    selectedNodeIds: [...value.selectedNodeIds],
    viewport: { ...value.viewport },
    panelLayout: {
      sizes: { ...value.panelLayout.sizes },
      collapsed: { ...value.panelLayout.collapsed },
      open: { ...value.panelLayout.open },
      activeMobileTab: value.panelLayout.activeMobileTab
    },
    librarySections: { ...value.librarySections },
    componentCategorySections: { ...value.componentCategorySections },
    flowComponentFavorites: [...value.flowComponentFavorites],
    flowRecentComponents: [...value.flowRecentComponents],
    flowDraftNodes: [...value.flowDraftNodes]
  })
}
