import { describe, expect, it } from 'vitest'
import { History } from '~/workbench/editor/history'
import { flowActionAdapter } from '~/features/flow/flowEditorDefinition'
import { worldActionAdapter } from '~/features/world/worldEditorDefinition'
import { structureActionAdapter } from '~/features/structure/structureEditorDefinition'
import { jsonFormActionAdapter } from '~/features/json-form/jsonFormEditorDefinition'
import { textureActionAdapter } from '~/features/texture/textureActionAdapter'
import { particleActionAdapter } from '~/features/particle/particleActionAdapter'
import { modelActionAdapter } from '~/features/model/modelActionAdapter'
import { createTextureEditorActions } from '~/features/texture/textureActions'
import { flattenActionGroups } from '~/workbench/editor/editorActions'
import type { EditorSession, EditorViewState } from '~/workbench/editor/editorDefinitions'

function session(
  viewState: EditorViewState,
  kind: 'collection' | 'binary' | 'document',
  value: unknown,
  isTextureSet = false,
  path = 'RP/textures/blocks/test.png'
): EditorSession {
  const history = new History<unknown>()
  const resource = {
    kind,
    isTextureSet,
    identity: `${kind}:test`,
    value: { value },
    loading: { value: false },
    error: { value: null },
    dirty: {
      get value() {
        return history.dirty
      }
    },
    revision: { value: 0 },
    history,
    dispose: () => undefined
  }
  return {
    tab: { kind: kind === 'binary' ? 'image' : 'file', path } as never,
    identity: 'test',
    definition: {} as never,
    viewState,
    resources: [resource] as never,
    dispose: () => undefined
  }
}

describe('editor action adapters', () => {
  it.each([worldActionAdapter, structureActionAdapter])(
    'reads the active studio tool from persisted view state',
    adapter => {
      expect(adapter.getState({}).tool).toBe('pencil')
      expect(adapter.getState({ studio: { tool: 'shape' } }).tool).toBe('shape')
      expect(adapter.getState({ studio: { tool: 'unknown' } }).tool).toBe('pencil')
    }
  )

  it('keeps Visual Editor controls in the shared tab action bar', () => {
    const calls: string[] = []
    let query = ''
    const capabilities = {
      query: () => query,
      setQuery: (value: string) => {
        query = value
      },
      problemCount: () => 2,
      nextProblem: () => calls.push('problem'),
      showAllOptional: () => false,
      toggleShowAllOptional: () => calls.push('optional'),
      openSource: () => calls.push('code')
    }
    const groups = jsonFormActionAdapter.createGroups(
      {
        session: session({}, 'document', null),
        activeTab: { kind: 'json-form', path: 'test.json' } as never,
        pane: {
          capabilities: { jsonForm: capabilities },
          panels: { toggle: (id: string) => calls.push(`panel:${id}`) }
        } as never
      },
      jsonFormActionAdapter.getState({})
    )
    const search = groups
      .flatMap(group => group.entries ?? [])
      .find(entry => 'type' in entry && entry.type === 'search')
    expect(search).toMatchObject({ id: 'jsonForm.find', label: 'Find a setting' })
    if (search && 'type' in search && search.type === 'search') search.onInput('health')
    expect(query).toBe('health')
    const actions = flattenActionGroups(groups)
    const problems = actions.find(action => action.id === 'jsonForm.nextProblem')!
    expect(typeof problems.badge === 'function' ? problems.badge() : problems.badge).toBe(2)
    for (const id of [
      'jsonForm.nextProblem',
      'jsonForm.showAllOptional',
      'jsonForm.panel.outline',
      'jsonForm.openSource'
    ])
      actions.find(action => action.id === id)!.run?.()
    expect(calls).toEqual(['problem', 'optional', 'panel:outline', 'code'])
  })

  it('round-trips the complete Flow pane state through the action adapter', () => {
    const viewState: EditorViewState = { hostOwned: 'keep' }
    const state = flowActionAdapter.getState(viewState)
    const update = {
      ...state,
      selectedNodeId: 'event:/events/demo:test',
      selectedNodeIds: ['event:/events/demo:test'],
      flowLibraryQuery: 'trigger',
      flowMinimapVisible: false,
      flowDraftNodes: [{ id: 'draft', name: 'trigger', label: 'Trigger', value: {} }],
      flowLayoutPending: true,
      panelLayout: {
        ...state.panelLayout,
        collapsed: { ...state.panelLayout.collapsed, library: true }
      }
    }

    flowActionAdapter.writeState(viewState, update)

    expect(viewState.hostOwned).toBe('keep')
    expect(flowActionAdapter.getState(viewState)).toMatchObject({
      selectedNodeId: 'event:/events/demo:test',
      selectedNodeIds: ['event:/events/demo:test'],
      flowLibraryQuery: 'trigger',
      flowMinimapVisible: false,
      flowDraftNodes: [{ id: 'draft', name: 'trigger', label: 'Trigger', value: {} }],
      flowLayoutPending: true,
      panelLayout: { collapsed: { library: true } }
    })
  })

  it('derives model selection and history from the composite resource', () => {
    const viewState: EditorViewState = { modelView: { tool: 'move' } }
    const current = session(viewState, 'collection', {
      geometry: null,
      geometryPath: 'model.geo.json',
      animation: null,
      animationPath: null,
      animationDirty: false,
      locks: {},
      selection: { geometry: 0, bone: 'root', cube: 0, locator: null, face: 'north' }
    })
    const state = modelActionAdapter.getState(viewState, current)

    expect(state).toMatchObject({
      tool: 'move',
      hasSelection: true,
      canAddToBone: true,
      selectionKind: 'cube'
    })
    modelActionAdapter.writeState(viewState, { ...state, panel: 'animate', snap: true })
    expect(viewState.modelView).toMatchObject({ tool: 'move', sidePanel: 'animate', snap: true })
    expect(viewState).not.toHaveProperty('modelActionState')
  })

  it('stores particle action presentation in the reactive root view state', () => {
    const viewState: EditorViewState = { view: 'recipe', cameraView: 'perspective' }
    const current = session(viewState, 'document', null)
    particleActionAdapter.writeState(viewState, {
      view: 'scenario',
      panels: {} as never,
      playing: false,
      time: 2,
      cameraView: 'front',
      texturePath: null
    })

    expect(particleActionAdapter.getState(viewState, current)).toMatchObject({
      view: 'scenario',
      playing: false,
      time: 2,
      cameraView: 'front'
    })
    expect(viewState).not.toHaveProperty('particleActionState')
  })

  it('normalizes the initial particle panel layout before actions render', () => {
    const viewState: EditorViewState = { view: 'file', panels: null }
    const state = particleActionAdapter.getState(viewState, session(viewState, 'document', null))

    // A view this version does not know falls back to the Recipe.
    expect(state.view).toBe('recipe')
    expect(state.panels.open).toEqual({
      preview: true,
      parts: true,
      recipe: true,
      timeline: true
    })
    expect(state.panels.activeMobileTab).toBe('preview')
  })

  it('keeps texture action state with texture view preferences', () => {
    const viewState: EditorViewState = {
      textureView: { tool: 'eraser', hasSelection: true, hasBiomeTint: true, showGrid: false }
    }
    const current = session(viewState, 'binary', null)
    const state = textureActionAdapter.getState(viewState, current)

    expect(state).toMatchObject({
      tool: 'eraser',
      hasSelection: true,
      hasBiomeTint: true,
      showGrid: false
    })
    textureActionAdapter.writeState(viewState, { ...state, tool: 'lasso', panels: undefined })
    expect(viewState.textureView).toMatchObject({ tool: 'lasso', hasBiomeTint: true })
    expect(viewState).not.toHaveProperty('textureActionState')
  })

  it('reads tool ids stored before the studio redesign as studio tools', () => {
    const viewState: EditorViewState = { textureView: { tool: 'brush' } }
    expect(textureActionAdapter.getState(viewState).tool).toBe('pencil')
  })

  it('exposes texture-set availability to the local panel actions', () => {
    const viewState: EditorViewState = { textureView: { tool: 'brush' } }
    const current = session(viewState, 'binary', null, true)
    const state = textureActionAdapter.getState(viewState, current)
    expect(state.hasTextureSet).toBe(true)
  })

  it('defaults Animation and Biome tint from the path until the studio reports them', () => {
    const viewState: EditorViewState = { textureView: { tool: 'pencil' } }
    const state = (path: string) =>
      textureActionAdapter.getState(viewState, session(viewState, 'binary', null, false, path))

    expect(state('RP/textures/blocks/stone.png')).toMatchObject({
      hasAnimation: true,
      hasBiomeTint: true
    })
    expect(state('RP/textures/items/icon.png')).toMatchObject({
      hasAnimation: false,
      hasBiomeTint: false
    })
    expect(state('RP/textures/blocks/stone_normal.png').hasBiomeTint).toBe(false)
    expect(state('RP/textures/blocks/stone_mer.tga').hasBiomeTint).toBe(false)
    const blockActions = createTextureEditorActions(state('RP/textures/blocks/stone.png'), null)
    expect(blockActions[2]!.actions.map(action => action.id)).toContain('texture.panel.biomeTint')

    viewState.textureView = { tool: 'pencil', hasAnimation: true, hasBiomeTint: false }
    expect(state('RP/textures/items/icon.png').hasAnimation).toBe(true)
    expect(state('RP/textures/blocks/stone.png').hasBiomeTint).toBe(false)
  })
})
