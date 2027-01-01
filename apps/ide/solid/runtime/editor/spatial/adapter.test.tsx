import { createMemo, createSignal } from '@solidjs/signals'
import { createLifetime } from '../../../../app/runtime/owner'
import { whenSettled } from '../../../../app/runtime/settled'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createEditorPanelLayoutState } from '@salplabs/ui/editor-panel-model'
import { createEditorPanelLayout } from '../../../../app/workbench/panels/createEditorPanelLayout'
import { VOXEL_STUDIO_PANEL_DESCRIPTORS } from '../../../../app/features/voxel-studio/studioPanels'
import type { EditorSession } from '../../../../app/workbench/editor/editorDefinitions'
import type {
  EditorPaneHandle,
  EditorPaneRenderContext
} from '../../../../app/workbench/editor/editorRegistry'
import type { PaneAdapterInput } from '~/workbench/editor/paneInput'
import type { SpatialPaneModel } from '../../../features/spatial/contracts'
import { ideContributions } from '../../../../app/workbench/editor/ideCompositionStore'
import { usePaneAdapters } from '../paneAdapters'
import { useSpatialPane } from './useSpatialPane'

vi.mock('../../../../app/composables/useIdePrefs', () => ({
  useIdePrefs: () => ({ worldRenderDistance: () => 12, worldFarDistance: () => 36 })
}))
const cleanups: Array<() => void> = []
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup()
})
function setup<T>(create: () => T) {
  const scope = createLifetime()
  const result = scope.run(create)!
  const dispose = () => scope.dispose()
  cleanups.push(dispose)
  return { result, dispose }
}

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
    viewState,
    updateViewState: (edit: (draft: Record<string, unknown>) => void) => edit(viewState),
    snapshotViewState: () => viewState
  } as unknown as EditorSession
  return { session, resource, viewState, open: vi.fn(), openSource: vi.fn() }
}
async function fixture(ready = true) {
  const first = owner('first'),
    next = owner('next')
  let selected = first
  let admitted = ready
  const mounted = setup(() => {
    const [readonly, setReadonly] = createSignal(false)
    const [active, setActive] = createSignal(first)
    const [context, writeContext] = createSignal<EditorPaneRenderContext | null>(
      ready ? ({ tab: first.session.tab } as EditorPaneRenderContext) : null
    )
    const props = createMemo<Record<string, unknown>>(() =>
      context()
        ? {
            path: active().session.tab.path,
            mode: 'edit',
            readonly: readonly(),
            context: { projectId: active().session.tab.id },
            resource: active().resource,
            viewState: active().viewState,
            onOpenPath: active().open,
            onOpenSource: active().openSource
          }
        : {}
    )
    const input = {
      key: () => active().session.tab.id,
      session: () => active().session,
      context,
      props,
      loading: () => false,
      error: () => null,
      retry() {},
      isCurrent: (session, key) =>
        admitted && selected.session === session && selected.session.tab.id === key,
      binding: { showPane: vi.fn() }
    } satisfies PaneAdapterInput
    return {
      adapter: useSpatialPane(input, () => {
        throw new Error('The adapter only passes this on.')
      }),
      input,
      setReadonly,
      select(next: typeof first) {
        selected = next
        setActive(next)
      },
      setContext(next: EditorPaneRenderContext | null) {
        admitted = next !== null
        writeContext(next)
      }
    }
  })
  await whenSettled()
  const model = () => mounted.result.adapter.pane()!.model as SpatialPaneModel
  return {
    first,
    next,
    ...mounted.result,
    result: mounted.result.adapter,
    dispose: mounted.dispose,
    model
  }
}
function panels() {
  return createEditorPanelLayout(
    () => VOXEL_STUDIO_PANEL_DESCRIPTORS,
    createEditorPanelLayoutState(VOXEL_STUDIO_PANEL_DESCRIPTORS)
  )
}

describe('native spatial adapter lifetime', () => {
  it('waits for context before admitting the restored resource and view state', async () => {
    const f = await fixture(false)
    expect(f.result.pane()).toBeNull()
    expect(f.result.handle()).toBeNull()
    expect(f.first.viewState).toHaveProperty('selectedLayer', 'secondary')
    f.setContext({ tab: f.first.session.tab } as EditorPaneRenderContext)
    await whenSettled()
    expect(f.result.pane()?.renderer).toBe('spatial')
    const snapshot = f.model().props()
    expect(snapshot.resource).toBe(f.first.resource)
    expect(snapshot.viewState).toBe(f.first.viewState)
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

  it('keeps the connection and materialized services when canonical context objects refresh', async () => {
    const f = await fixture()
    const first = f.result.pane()!,
      connectionId = first.connectionId,
      model = f.model()
    const presentation = { undo: vi.fn() }
    const disconnect = model.commands.connect(presentation, panels())
    cleanups.push(disconnect)
    await whenSettled()
    const handle = f.result.handle()
    for (let count = 0; count < 3; count++)
      f.setContext({ tab: f.first.session.tab, fontSize: 13 + count } as EditorPaneRenderContext)
    await whenSettled()
    expect(f.result.pane()).toBe(first)
    expect(f.result.pane()!.connectionId).toBe(connectionId)
    expect(f.model()).toBe(model)
    expect(f.result.handle()).toBe(handle)
    model.commands.openPath('BP/structures/member.mcstructure')
    expect(f.first.open).toHaveBeenCalledExactlyOnceWith('BP/structures/member.mcstructure')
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
    expect(f.first.open).not.toHaveBeenCalled()
    expect(f.next.open).not.toHaveBeenCalled()
    expect(f.next.openSource).not.toHaveBeenCalled()
    model.commands.connect({ undo: vi.fn() }, panels())
    expect(f.result.handle()).toBeNull()
  })

  it('captures local state on context loss and scope disposal without admitting later callbacks', async () => {
    const f = await fixture(),
      first = f.model()
    const finish = vi.fn(() => first.commands.persist({ inspectorTab: 'history' }))
    const disconnect = first.commands.connect({ persistTransientState: finish }, panels())
    cleanups.push(disconnect)
    f.setContext(null)
    await whenSettled()
    expect(finish).toHaveBeenCalledOnce()
    expect(f.result.pane()).toBeNull()
    expect(f.first.viewState.inspectorTab).toBe('history')
    expect(first.commands.isCurrent()).toBe(false)
    f.setContext({ tab: f.first.session.tab } as EditorPaneRenderContext)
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
    expect(f.first.open).not.toHaveBeenCalled()
  })
})

it('allocates one spatial adapter factory for both world and structure renderer aliases', async () => {
  const f = await fixture()
  const factory = vi.fn(() => ({ pane: () => null, handle: (): EditorPaneHandle | null => null }))
  const removeWorld = ideContributions().paneRegistrations.registerAdapter('world', factory),
    removeStructure = ideContributions().paneRegistrations.registerAdapter('structure', factory)
  cleanups.push(removeWorld, removeStructure)
  setup(() => usePaneAdapters(f.input))
  await whenSettled()
  expect(factory).toHaveBeenCalledOnce()
  const world = owner('world', 'world')
  f.select(world)
  f.setContext({ tab: world.session.tab } as EditorPaneRenderContext)
  await whenSettled()
  expect(factory).toHaveBeenCalledOnce()
})
