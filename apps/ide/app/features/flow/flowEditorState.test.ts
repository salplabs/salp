import { describe, expect, it } from 'vitest'
import { flowEditorViewState, writeFlowEditorViewState } from './flowEditorState'

describe('Flow Editor view state', () => {
  it('provides stable defaults for a new editor', () => {
    const state = flowEditorViewState()

    expect(state).toMatchObject({
      selectedNodeId: null,
      selectedNodeIds: [],
      viewport: { x: 0, y: 0, scale: 1 },
      flowComponentFilter: 'all',
      flowLibraryQuery: '',
      flowMinimapVisible: true,
      flowSnapToGrid: true,
      flowDraftNodes: [],
      flowLayoutPending: false,
      flowLayoutDraft: null
    })
    expect(state.panelLayout.open).toMatchObject({ library: true, graph: true, inspector: true })
  })

  it('normalizes restored selection, filters, and transient drafts', () => {
    const state = flowEditorViewState({
      selectedNodeId: 'event:/events/demo:test',
      selectedNodeIds: ['component:/components/a', 'component:/components/a'],
      viewport: { x: 18, y: -4, scale: 0 },
      flowComponentFilter: 'recent',
      flowLibraryQuery: 'trigger',
      flowMinimapVisible: false,
      flowRecentComponents: ['a', 'a', 'b'],
      flowDraftNodes: [
        { id: 'one', name: 'trigger', label: 'Trigger', value: {} },
        { id: 42, name: 'invalid' }
      ]
    })

    expect(state.selectedNodeIds).toEqual(['event:/events/demo:test', 'component:/components/a'])
    expect(state.viewport).toEqual({ x: 18, y: -4, scale: 1 })
    expect(state.flowComponentFilter).toBe('recent')
    expect(state.flowLibraryQuery).toBe('trigger')
    expect(state.flowMinimapVisible).toBe(false)
    expect(state.flowRecentComponents).toEqual(['a', 'b'])
    expect(state.flowDraftNodes).toHaveLength(1)
  })

  it('round-trips every Flow-owned field without erasing host state', () => {
    const state = flowEditorViewState({
      selectedNodeId: 'response:draft:one',
      selectedNodeIds: ['response:draft:one'],
      librarySections: { components: true },
      componentCategorySections: { behavior: false },
      flowComponentFavorites: ['minecraft:health'],
      flowRecentComponents: ['minecraft:movement'],
      flowLibraryQuery: 'health',
      flowMinimapVisible: false,
      flowSnapToGrid: false,
      flowDraftNodes: [{ id: 'one', name: 'run_command', label: 'Run command', value: {} }],
      flowLayoutPending: true,
      flowLayoutDraft: {
        key: 'BP/entities/test.json',
        layout: {
          viewport: { x: 2, y: 3, scale: 0.8 },
          nodes: {},
          groups: {},
          draftNodes: [
            { id: 'two', name: 'trigger', label: 'Trigger', value: { event: 'demo:go' } }
          ]
        }
      }
    })
    const target: Record<string, unknown> = { hostOwned: 'keep' }

    writeFlowEditorViewState(target, state)

    expect(target.hostOwned).toBe('keep')
    expect(flowEditorViewState(target)).toEqual(state)
  })
})
