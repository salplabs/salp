import { createSignal, setContext } from '@solidjs/signals'
import { createVoxelClipboardStore, VoxelClipboardKey } from '../../../shared/voxelClipboardModel'
import { whenSettled } from '../../../runtime/settled'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createEditorPanelLayoutState } from '@salplabs/ui/editor-panel-model'
import { createEditorPanelLayout } from '../../../workbench/panels/createEditorPanelLayout'
import { VOXEL_STUDIO_PANEL_DESCRIPTORS } from '../../voxel-studio/studioPanels'
import type { EditorSession } from '../../../workbench/editor/editorDefinitions'
import type { SpatialPaneModel } from './contracts'
import { showSession } from '../../../../solid/runtime/editor/pane.fixture'
import { spatialPane } from './spatialPane'

vi.mock('../../../shell/useIdePrefs', () => ({
  useIdePrefs: () => ({ worldRenderDistance: () => 12, worldFarDistance: () => 36 })
}))
const cleanups: Array<() => void> = []
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup()
})

function owner(id: string, kind: 'world' | 'structure' = 'structure') {
  const viewState: Record<string, unknown> = {
    selectedLayer: 'secondary',
    inspectorTab: 'details',
    studio: {
      tool: 'select',
      camera: { target: { x: 7, y: 8, z: 9 } },
      selection: { min: { x: 1, y: 2, z: 3 }, max: { x: 4, y: 5, z: 6 } }
    }
  }
  const resource = {
    kind: 'binary',
    identity: `binary:${id}`,
    value: { value: null },
    loading: { value: false },
    error: { value: null },
    dirty: { value: false },
    revision: { value: 0 },
    conflict: { value: null },
    history: { undoSize: 0, redoSize: 0 }
  }
  const session = {
    tab: { id, path: `BP/structures/${id}.mcstructure`, kind },
    resources: [resource],
    context: { projectId: id },
    viewState,
    updateViewState: (edit: (draft: Record<string, unknown>) => void) => edit(viewState),
    snapshotViewState: () => viewState
  } as unknown as EditorSession
  return { session, resource, viewState }
}
async function fixture(ready = true, kind?: 'world' | 'structure') {
  const first = owner('first', kind),
    next = owner('next')
  const [readonly, setReadonly] = createSignal(false)
  const [fontSize, setFontSize] = createSignal(13)
  const emit = vi.fn()
  const createSource = () => {
    throw new Error('The pane only passes this on.')
  }
  const result = showSession(
    { createPane: pane => spatialPane(pane, createSource) },
    ready ? first.session : null,
    {
      services: () => ({ readonly: readonly(), fontSize: fontSize() }),
      emit,
      provide: () => setContext(VoxelClipboardKey, createVoxelClipboardStore())
    }
  )
  cleanups.push(result.dispose)
  await whenSettled()
  return {
    first,
    next,
    result,
    emit,
    setReadonly,
    setFontSize,
    select: (next: typeof first | null) => result.select(next && next.session),
    dispose: result.dispose,
    model: () => result.model<SpatialPaneModel>()
  }
}
function panels() {
  return createEditorPanelLayout(
    () => VOXEL_STUDIO_PANEL_DESCRIPTORS,
    createEditorPanelLayoutState(VOXEL_STUDIO_PANEL_DESCRIPTORS)
  )
}

it('opens other files from a world', async () => {
  const f = await fixture(true, 'world')
  const { commands, props } = f.model()
  expect(props().kind).toBe('world')
  commands.openPath('BP/structures/house.mcstructure')
  commands.openSource('BP/blocks/lamp.json')
  expect(f.emit.mock.calls).toEqual([
    [{ type: 'open-path', path: 'BP/structures/house.mcstructure', preview: false }, 'first'],
    [{ type: 'open-source', path: 'BP/blocks/lamp.json' }, 'first']
  ])
})

describe('the pane of a structure', () => {
  it('waits for its session before it shows the restored resource and view state', async () => {
    const f = await fixture(false)
    expect(f.result.pane()).toBeNull()
    expect(f.result.handle()).toBeNull()
    expect(f.first.viewState).toHaveProperty('selectedLayer', 'secondary')
    f.select(f.first)
    await whenSettled()
    expect(f.result.pane()?.type).toBe('feature')
    const snapshot = f.model().props()
    expect(snapshot.resource).toBe(f.first.resource)
    expect(snapshot.viewState).toEqual(f.first.viewState)
    expect(snapshot.viewState).toMatchObject({
      inspectorTab: 'details',
      studio: { tool: 'select', camera: { target: { x: 7, y: 8, z: 9 } } }
    })
    expect(snapshot.worldRenderDistance).toBe(12)
    expect(snapshot.worldFarDistance).toBe(36)
  })

  it('updates read-only access on the connected studio', async () => {
    const f = await fixture()
    const model = f.model()
    const handle = { undo: vi.fn() }
    cleanups.push(model.commands.connect(handle, panels()))
    expect(model.props().readonly).toBe(false)
    f.setReadonly(true)
    await whenSettled()
    expect(f.model()).toBe(model)
    expect(model.props().readonly).toBe(true)
    expect(f.result.handle()).toBe(handle)
  })

  it('keeps the editor connected when the services of the workbench change', async () => {
    const f = await fixture()
    const first = f.result.pane()!,
      connectionId = first.connectionId,
      model = f.model()
    const presentation = { undo: vi.fn() }
    const disconnect = model.commands.connect(presentation, panels())
    cleanups.push(disconnect)
    await whenSettled()
    const handle = f.result.handle()
    for (const size of [14, 15, 16]) {
      f.setFontSize(size)
      await whenSettled()
    }
    expect(f.result.pane()).toBe(first)
    expect(f.result.pane()!.connectionId).toBe(connectionId)
    expect(f.model()).toBe(model)
    expect(f.result.handle()).toBe(handle)
    model.commands.openPath('BP/structures/member.mcstructure')
    expect(f.emit).toHaveBeenCalledExactlyOnceWith(
      { type: 'open-path', path: 'BP/structures/member.mcstructure', preview: false },
      'first'
    )
  })

  it('persists the departing presentation into its captured view state before revoking it', async () => {
    const f = await fixture(),
      model = f.model()
    const finalState = {
      inspectorTab: 'selection',
      studio: { tool: 'brush', camera: { target: { x: 41, y: 42, z: 43 } } }
    }
    const final = vi.fn(() => model.commands.persist(finalState))
    const disconnect = model.commands.connect({ persistTransientState: final }, panels())
    cleanups.push(disconnect)
    f.select(f.next)
    await whenSettled()
    expect(final).toHaveBeenCalledOnce()
    expect(f.first.viewState).toMatchObject(finalState)
    expect(f.next.viewState).toMatchObject({ inspectorTab: 'details', studio: { tool: 'select' } })
    expect(model.commands.isCurrent()).toBe(false)
    model.commands.persist({ inspectorTab: 'retired' })
    model.commands.openPath('BP/retired.mcstructure')
    model.commands.openSource('BP/retired.json')
    expect(f.first.viewState).toMatchObject(finalState)
    expect(f.emit).not.toHaveBeenCalled()
    model.commands.connect({ undo: vi.fn() }, panels())
    expect(f.result.handle()).toBeNull()
  })

  it('saves its state when its tab leaves and when the group closes, and does nothing afterwards', async () => {
    const f = await fixture(),
      first = f.model()
    const finish = vi.fn(() => first.commands.persist({ inspectorTab: 'history' }))
    const disconnect = first.commands.connect({ persistTransientState: finish }, panels())
    cleanups.push(disconnect)
    f.select(null)
    await whenSettled()
    expect(finish).toHaveBeenCalledOnce()
    expect(f.result.pane()).toBeNull()
    expect(f.first.viewState.inspectorTab).toBe('history')
    expect(first.commands.isCurrent()).toBe(false)
    f.select(f.first)
    await whenSettled()
    const restored = f.model()
    expect(restored).not.toBe(first)
    expect(restored.props().viewState.inspectorTab).toBe('history')
    const disposeCapture = vi.fn(() => restored.commands.persist({ inspectorTab: 'details' }))
    cleanups.push(restored.commands.connect({ persistTransientState: disposeCapture }, panels()))
    f.dispose()
    expect(disposeCapture).toHaveBeenCalledOnce()
    expect(f.first.viewState.inspectorTab).toBe('details')
    restored.commands.persist({ inspectorTab: 'late' })
    restored.commands.openPath('BP/late.mcstructure')
    expect(f.first.viewState.inspectorTab).toBe('details')
    expect(f.emit).not.toHaveBeenCalled()
  })
})
