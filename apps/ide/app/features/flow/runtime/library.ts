import type { FlowState } from './state'
import { createMemo as computed, createEffect } from '@solidjs/signals'

import type { Accessor as ComputedRef } from '@solidjs/signals'

import {
  dynamicEntryStarter,
  type JsonEditorModel,
  type JsonEditorProperty
} from '@salpland/ide-runtime/browser'
import {
  type FlowGraph,
  type FlowEventResponseCatalogEntry,
  flowLibraryMatch,
  groupFlowComponents,
  type FlowComponentCategory,
  propertyStarter
} from '@salpland/editor-flow'
import type { FlowEditorViewState, FlowLibrarySection } from '../flowEditorState'
/** Something that can be placed from the library, the quick-add palette, or a drag. */
export type FlowLibraryPlacement =
  | { kind: 'component'; name: string; value: unknown }
  | { kind: 'event'; name: string }
  | { kind: 'response'; entry: FlowEventResponseCatalogEntry }

type FlowLibraryOptions = {
  initialViewState: FlowEditorViewState
  graph: ComputedRef<FlowGraph>
  componentSchemaNames: ComputedRef<string[]>
  componentCatalogProperties: ComputedRef<JsonEditorProperty[]>
  componentCatalogDynamicProperties: ComputedRef<JsonEditorModel['dynamicProperties']>
  eventResponseCatalog: ComputedRef<FlowEventResponseCatalogEntry[]>
  filterCatalog: ComputedRef<FlowEventResponseCatalogEntry[]>
  builtInEvents: ComputedRef<string[]>
  onChange: () => void
}

export function createFlowLibrary(options: FlowLibraryOptions, commandState: FlowState) {
  const { graph, onChange } = options
  const {
    query,
    librarySections,
    componentCategorySections,
    componentFavorites,
    recentComponents,
    componentLibraryFilter,
    searchIndex,
    draggingPlacement: dragging
  } = commandState

  const componentLibrary = computed(() => {
    const names = new Set(options.componentSchemaNames())
    for (const node of graph().nodes) {
      if (node.kind === 'component' && node.summary) names.add(node.summary)
    }
    const schemas = new Map(
      options.componentCatalogProperties().map(property => [property.name, property])
    )
    return [...names].sort().map(name => {
      const schema = schemas.get(name)
      const starter = schema ? propertyStarter(schema) : undefined
      const value = schema
        ? (starter ?? {})
        : options.componentCatalogDynamicProperties()
          ? (dynamicEntryStarter(options.componentCatalogDynamicProperties()) ?? {})
          : {}
      return [name, value] as [string, unknown]
    })
  })

  const filteredComponentLibrary = computed(() => {
    const favorites = new Set(componentFavorites())
    const recent = new Set(recentComponents())
    return componentLibrary().filter(([name]) => {
      if (componentLibraryFilter() === 'favorites' && !favorites.has(name)) return false
      if (componentLibraryFilter() === 'recent' && !recent.has(name)) return false
      return flowLibraryMatch(name, query())
    })
  })
  const componentLibraryGroups = computed(() => groupFlowComponents(filteredComponentLibrary()))
  const componentLibraryResultCount = computed(() => filteredComponentLibrary().length)
  const filteredEventLibrary = computed(() =>
    options.builtInEvents().filter(name => flowLibraryMatch(name, query()))
  )
  const filteredFilterCatalog = computed(() =>
    options
      .filterCatalog()
      .filter(entry => flowLibraryMatch(`${entry.label} ${entry.description}`, query()))
  )
  const filteredEventResponseCatalog = computed(() =>
    options
      .eventResponseCatalog()
      .filter(
        entry =>
          entry.name !== 'filters' && flowLibraryMatch(`${entry.name} ${entry.label}`, query())
      )
  )
  const searchMatches = computed(() =>
    graph().nodes.filter(node =>
      flowLibraryMatch(`${node.label} ${node.summary ?? ''} ${node.kind}`, query())
    )
  )
  const searchResultLabel = computed(() => {
    const count = searchMatches().length
    if (!count) return 'No graph matches'
    return `${searchIndex() >= 0 ? searchIndex() + 1 : 0} of ${count} in graph`
  })

  function toggleLibrarySection(section: FlowLibrarySection) {
    commandState.update(_flowDraft => {
      _flowDraft.librarySections = {
        ...commandState.snapshot().librarySections,
        [section]: !commandState.snapshot().librarySections[section]
      }
    })
    onChange()
  }

  function toggleComponentCategory(category: FlowComponentCategory) {
    commandState.update(_flowDraft => {
      _flowDraft.componentCategorySections = {
        ...commandState.snapshot().componentCategorySections,
        [category]: !commandState.snapshot().componentCategorySections[category]
      }
    })
    onChange()
  }

  function isComponentFavorite(name: string): boolean {
    return commandState.snapshot().componentFavorites.includes(name)
  }

  function toggleComponentFavorite(name: string) {
    commandState.update(_flowDraft => {
      _flowDraft.componentFavorites = isComponentFavorite(name)
        ? commandState.snapshot().componentFavorites.filter(candidate => candidate !== name)
        : [...commandState.snapshot().componentFavorites, name]
    })
    onChange()
  }

  function recordRecentComponent(name: string) {
    commandState.update(_flowDraft => {
      _flowDraft.recentComponents = [
        name,
        ...commandState.snapshot().recentComponents.filter(candidate => candidate !== name)
      ].slice(0, 8)
    })
    onChange()
  }

  function startLibraryDrag(placement: FlowLibraryPlacement) {
    commandState.update(_flowDraft => {
      _flowDraft.draggingPlacement = placement
    })
  }

  function endLibraryDrag() {
    commandState.update(_flowDraft => {
      _flowDraft.draggingPlacement = null
    })
  }

  createEffect(componentLibraryFilter, () => onChange(), { defer: true })

  createEffect(
    query,
    () => {
      commandState.update(_flowDraft => {
        _flowDraft.searchIndex = -1
      })
      onChange()
    },
    { defer: true }
  )

  createEffect(
    searchMatches,
    matches => {
      if (commandState.snapshot().searchIndex >= matches.length)
        commandState.update(_flowDraft => {
          _flowDraft.searchIndex = -1
        })
    },
    { defer: true }
  )

  return {
    snapshot: commandState.snapshot,
    query,
    librarySections,
    componentCategorySections,
    componentFavorites,
    componentLibraryFilter,
    componentLibrary,
    componentLibraryGroups,
    componentLibraryResultCount,
    filteredEventLibrary,
    filteredFilterCatalog,
    filteredEventResponseCatalog,
    searchMatches,
    searchResultLabel,
    draggingPlacement: dragging,
    toggleLibrarySection,
    toggleComponentCategory,
    toggleComponentFavorite,
    recordRecentComponent,
    startLibraryDrag,
    endLibraryDrag
  }
}
