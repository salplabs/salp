import { createVoxelClipboardStore } from '~/workbench/editor/voxelClipboardModel'
import { cleanup, render } from '@solidjs/testing-library'
import { createSignal, flush, Loading, runWithOwner, type Component } from 'solid-js'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { WorldPreviewResource } from '~/features/world/worldResource'
import type { StructureResource } from '../structureResource'
import type { EditorPaneHandle } from '~/workbench/editor/editorRegistry'
import { rememberEditorPanels } from '~/workbench/editorPanels/editorPanelLayoutCache'
import { createStructureStudioSource } from '~/features/voxel-studio/adapters/structureStudioSourceModel'
import { createWorldStudioSource } from '~/features/voxel-studio/adapters/worldStudioSourceModel'
import type { CreateSpatialSource } from '~/features/voxel-studio/adapters/spatialSource'
import type { SpatialPaneModel, SpatialProps } from './contracts'
import { opens } from '~/workbench/studio/ui/opens.fixture'
import { useSpatialRuntime, type SpatialRuntime } from './useSpatialRuntime'
import { previewReleaseChanged } from '~/workbench/preview/previewReleaseRevision'

const catalogLoads = vi.hoisted(() =>
  vi.fn(async () => ({
    library: { blocks: {} },
    files: { blocks: {}, terrain: {}, geometries: {} }
  }))
)
vi.mock('~/features/shared/worldBlocks', () => ({ loadWorldBlockLibrary: catalogLoads }))
/** The app's vanilla packs state, set by tests. */
const vanilla = vi.hoisted(() => ({ set: (_state: unknown) => {} }))
vi.mock('~/vanillaPacks', async () => {
  const { createSignal } = await import('solid-js')
  const [state, setState] = createSignal<unknown>({
    status: { kind: 'checking' },
    install: { kind: 'idle' }
  })
  vanilla.set = next => setState(() => next)
  return {
    vanillaPacks: {
      state,
      canDownload: () => true,
      request: vi.fn(async () => 'cancelled'),
      refresh: vi.fn(async () => ({ kind: 'missing' }))
    }
  }
})
beforeEach(() => catalogLoads.mockClear())
afterEach(cleanup)
function renderProbe(Probe: Component) {
  return render(() => (
    <Loading fallback={<span>loading</span>}>
      <Probe />
    </Loading>
  ))
}

function fixture(initialState: Record<string, unknown> = {}) {
  const indices = new Int32Array(8).fill(-1)
  const mesh = () => ({
    positions: new Int16Array(),
    normals: new Int8Array(),
    uvs: new Uint16Array(),
    colors: new Uint8Array(),
    indices: new Uint32Array(),
    groups: []
  })
  const preview = {
    size: { x: 2, y: 2, z: 2 },
    sceneGeneration: 0,
    palette: [{ name: 'minecraft:stone', states: {}, version: 1 }],
    blockIndices: indices,
    primaryBlockIndices: indices,
    regions: [
      {
        key: { x: 0, y: 0, z: 0 },
        mesh: mesh(),
        secondaryMesh: mesh(),
        pickBlocks: [],
        secondaryPickBlocks: []
      }
    ],
    entities: []
  }
  const value = { value: { preview } }
  const undo: Int32Array[] = [],
    redo: Int32Array[] = []
  const history = { canUndo: false, canRedo: false, undoSize: 0, redoSize: 0 }
  const changed = () => {
    history.canUndo = !!undo.length
    history.canRedo = !!redo.length
    history.undoSize = undo.length
    history.redoSize = redo.length
    preview.sceneGeneration++
    publish(props)
  }
  const applyEdits = vi.fn(
    async (edits: Array<{ x: number; y: number; z: number; paletteIndex: number }>) => {
      undo.push(preview.blockIndices.slice())
      redo.length = 0
      for (const edit of edits)
        preview.blockIndices[(edit.x * 2 + edit.y) * 2 + edit.z] = edit.paletteIndex
      changed()
      return true
    }
  )
  const resource = {
    kind: 'binary',
    value,
    error: { value: null },
    loading: { value: false },
    dirty: { value: false },
    revision: { value: 0 },
    conflict: { value: null },
    history,
    applyEdits,
    undo: async () => {
      const previous = undo.pop()
      if (!previous) return false
      redo.push(preview.blockIndices.slice())
      preview.blockIndices.set(previous)
      changed()
      return true
    },
    redo: async () => {
      const next = redo.pop()
      if (!next) return false
      undo.push(preview.blockIndices.slice())
      preview.blockIndices.set(next)
      changed()
      return true
    },
    flush: vi.fn(async () => {}),
    revert: vi.fn(async () => true)
  } as unknown as StructureResource
  const saved: Record<string, unknown> = initialState
  let handle: EditorPaneHandle | undefined
  const props: SpatialProps = {
    kind: 'structure',
    path: 'BP/structures/test.mcstructure',
    mode: 'edit',
    viewState: saved,
    resource,
    context: null,
    worldRenderDistance: 8
  }
  const [readProps, publish] = createSignal(props, { equals: false })
  const model: SpatialPaneModel = {
    createSource: createStructureStudioSource as CreateSpatialSource,
    props: readProps,
    commands: {
      isCurrent: () => true,
      clipboard: createVoxelClipboardStore(),
      panelMemory: rememberEditorPanels({
        tab: props,
        viewState: saved,
        updateViewState: edit => edit(saved)
      }),
      persist: patch => Object.assign(saved, patch),
      openPath() {},
      openSource() {},
      connect(next) {
        handle = next
        return () => {
          handle = undefined
        }
      }
    }
  }
  let runtime!: SpatialRuntime
  let mounts = 0
  function Probe() {
    if (++mounts > 3) throw new Error('Spatial controller restarted while catalog IO was pending')
    runtime = useSpatialRuntime(model)
    return <span>{runtime.source.loading() ?? 'ready'}</span>
  }
  const attach = async () => {
    const view = renderProbe(Probe)
    await vi.waitFor(() => {
      flush()
      expect(handle).toBeDefined()
    })
    expect(catalogLoads.mock.calls.length).toBe(mounts)
    return view
  }
  return {
    model,
    attach,
    resource,
    props,
    setReadonly(value: boolean) {
      props.readonly = value
      publish(props)
    },
    setResource(next: StructureResource) {
      props.resource = next
      publish(props)
    },
    runtime: () => runtime,
    handle: () => handle!,
    history,
    preview,
    saved,
    applyEdits
  }
}
it('changes edit access without replacing the structure source or studio', async () => {
  const f = fixture()
  const view = await f.attach()
  const runtime = f.runtime()
  const handle = f.handle()
  expect(runtime.source.editable()).toBe(true)
  f.setReadonly(true)
  flush()
  expect(runtime.source.editable()).toBe(false)
  expect(f.runtime()).toBe(runtime)
  expect(f.handle()).toBe(handle)
  f.setReadonly(false)
  flush()
  expect(runtime.source.editable()).toBe(true)
  expect(catalogLoads).toHaveBeenCalledOnce()
  view.unmount()
})

it('routes native block edits, undo/redo and flush through the retained resource and revokes detached handles', async () => {
  const f = fixture(),
    view = await f.attach(),
    r = f.runtime(),
    handle = f.handle()
  r.studio.setSelection({ min: { x: 0, y: 0, z: 0 }, max: { x: 0, y: 0, z: 0 } })
  await r.studio.selectionOps.fill(f.preview.palette[0]!)
  await handle.flush!()
  flush()
  expect(f.applyEdits).toHaveBeenCalledOnce()
  expect(f.history.undoSize).toBe(1)
  expect(f.preview.blockIndices[0]).toBe(0)
  await handle.undo!()
  expect(f.preview.blockIndices[0]).toBe(-1)
  await handle.redo!()
  expect(f.preview.blockIndices[0]).toBe(0)
  expect(catalogLoads).toHaveBeenCalledOnce()
  view.unmount()
  await handle.undo!()
  expect(f.preview.blockIndices[0]).toBe(0)
})
it('restores local inspector, tool and panel geometry on a new native presentation', async () => {
  const f = fixture(),
    first = await f.attach(),
    r = f.runtime()
  r.studio.setTool('select')
  r.layout.setSize('inspector', 360)
  flush()
  await vi.waitFor(() => {
    flush()
    expect((f.saved.studio as { tool: string } | undefined)?.tool).toBe('select')
  })
  first.unmount()
  const second = await f.attach()
  expect(f.runtime().studio.persisted.tool).toBe('select')
  expect(f.runtime().layout.state.sizes.inspector).toBe(360)
  second.unmount()
})

it('captures same-turn tool and selection state before a presentation retires', async () => {
  const f = fixture()
  const view = await f.attach()
  f.runtime().studio.setTool('select')
  f.runtime().studio.setSelection({ min: { x: 0, y: 0, z: 0 }, max: { x: 1, y: 1, z: 1 } })
  await f.handle().persistTransientState!()
  expect((f.saved.studio as { tool: string }).tool).toBe('select')
  expect((f.saved.studio as { selection: unknown }).selection).toEqual({
    min: { x: 0, y: 0, z: 0 },
    max: { x: 1, y: 1, z: 1 }
  })
  view.unmount()
})
it('does not redirect a queued Revert into a replacement resource', async () => {
  const f = fixture()
  const view = await f.attach()
  let release!: () => void
  const pending = new Promise<void>(resolve => {
    release = resolve
  })
  vi.spyOn(f.runtime().studio, 'flush').mockReturnValueOnce(pending)
  const revert = f.handle().revert!()
  const replacement = { ...f.resource, revert: vi.fn(async () => true) } as StructureResource
  f.setResource(replacement)
  flush()
  release()
  expect(await revert).toBe(false)
  expect(f.resource.revert).not.toHaveBeenCalled()
  expect(replacement.revert).not.toHaveBeenCalled()
  view.unmount()
})
it('finishes flush against its admitted resource when ownership changes while waiting', async () => {
  const f = fixture()
  const view = await f.attach()
  let release!: () => void
  const pending = new Promise<void>(resolve => {
    release = resolve
  })
  vi.spyOn(f.runtime().studio, 'flush').mockReturnValueOnce(pending)
  const saving = f.handle().flush!()
  const replacement = { ...f.resource, flush: vi.fn(async () => {}) } as StructureResource
  f.setResource(replacement)
  flush()
  release()
  await saving
  expect(f.resource.flush).toHaveBeenCalledOnce()
  expect(replacement.flush).not.toHaveBeenCalled()
  view.unmount()
})

function worldPane(props: () => SpatialProps): SpatialPaneModel {
  return {
    createSource: createWorldStudioSource as CreateSpatialSource,
    props,
    commands: {
      isCurrent: () => true,
      clipboard: createVoxelClipboardStore(),
      persist() {},
      openPath() {},
      openSource() {},
      connect() {
        return () => {}
      }
    }
  }
}

it('restarts world streaming for a new canonical owner without remounting the studio', async () => {
  const resource = () =>
    ({
      kind: 'retained',
      value: { value: null },
      error: { value: null },
      loading: { value: false },
      dirty: { value: false },
      restoredGeneration: () => 0,
      admitLoads: vi.fn(() => ({ owner: Symbol(), generation: 1 })),
      reloadSummaries: vi.fn(async () => {}),
      takeRecoveredEdits: () => []
    }) as unknown as WorldPreviewResource
  const first = resource(),
    second = resource()
  const props: SpatialProps = {
    kind: 'world',
    path: 'worlds/test',
    viewState: {},
    context: null,
    resource: first,
    worldRenderDistance: 8
  }
  const [readProps, setProps] = createSignal(props)
  const model = worldPane(readProps)
  let runtime!: SpatialRuntime,
    mounts = 0
  function Probe() {
    mounts++
    runtime = useSpatialRuntime(model)
    return <span>{runtime.source.loading() ?? 'ready'}</span>
  }
  const view = renderProbe(Probe)
  await vi.waitFor(() => {
    flush()
    expect(first.reloadSummaries).toHaveBeenCalledOnce()
  })
  setProps({ ...props, resource: second })
  await vi.waitFor(() => {
    flush()
    expect(second.reloadSummaries).toHaveBeenCalledOnce()
  })
  expect(mounts).toBe(1)
  view.unmount()
})

it('invalidates stable thumbnail owners only after clearing a newly loaded catalog', async () => {
  let resolve!: (value: Awaited<ReturnType<typeof catalogLoads>>) => void
  catalogLoads.mockReturnValueOnce(
    new Promise(done => {
      resolve = done
    })
  )
  const f = fixture(),
    view = await f.attach()
  try {
    const r = f.runtime(),
      before = r.studio.iconRevision()
    expect(r.catalog().library).toBeNull()
    const clear = vi.spyOn(r.studio.icons, 'clear')
    resolve({ library: { blocks: {} }, files: { blocks: {}, terrain: {}, geometries: {} } })
    await vi.waitFor(() => {
      flush()
      expect(r.studio.iconRevision()).toBeGreaterThan(before)
      expect(r.catalog().library).toBeTruthy()
    })
    expect(clear).toHaveBeenCalled()
    expect(catalogLoads).toHaveBeenCalledOnce()
    expect(f.runtime()).toBe(r)
  } finally {
    view.unmount()
  }
})

it('settles restored World admission when summary status republishes the same resource owner', async () => {
  let finish!: () => void
  const pending = new Promise<void>(resolve => {
    finish = resolve
  })
  let admissions = 0
  const resource = {
    kind: 'retained',
    value: { value: null },
    error: { value: null },
    loading: { value: false },
    dirty: { value: false },
    restoredGeneration: () => 0,
    admitLoads: vi.fn(() => ({ owner: Symbol(), generation: 1 })),
    takeRecoveredEdits: () => [],
    reloadSummaries: vi.fn(async () => {
      // Real summary reads publish loading/descriptor/revision through the pane
      // model. Bound the old feedback loop so the regression fails finitely.
      if (++admissions > 3) throw new Error('Summary admission feedback')
      notify()
      await pending
      notify()
    })
  } as unknown as WorldPreviewResource
  const props: SpatialProps = {
    kind: 'world',
    path: 'worlds/restored',
    resource,
    context: null,
    worldRenderDistance: 8,
    viewState: {}
  }
  const [readProps, setProps] = createSignal(props)
  // Like the real world resource, update the status outside the memo that requested the summaries.
  const notify = () => runWithOwner(null, () => setProps({ ...props }))
  const model = worldPane(readProps)
  const connect = vi.spyOn(model.commands, 'connect')
  model.commands.panelMemory = { load: () => ({ activeMobileTab: 'inspector' }), save() {} }
  let runtime!: SpatialRuntime
  function Probe() {
    runtime = useSpatialRuntime(model)
    return <span>{runtime.source.loading() ?? 'ready'}</span>
  }
  const view = renderProbe(Probe)
  try {
    await vi.waitFor(() => {
      flush()
      expect(connect).toHaveBeenCalledOnce()
      expect(resource.reloadSummaries).toHaveBeenCalledOnce()
    })
    finish()
    await vi.waitFor(() => {
      flush()
      expect(runtime.source.editable()).toBe(true)
      expect(runtime.source.loading()).toBeNull()
    })
    expect(resource.reloadSummaries).toHaveBeenCalledOnce()
    expect(connect).toHaveBeenCalledOnce()
    expect(runtime.source.error()).toBeNull()
    expect(runtime.layout.snapshot().activeMobileTab).toBe('inspector')
  } finally {
    finish()
    view.unmount()
  }
})

function worldRevertFixture() {
  const resource = {
    kind: 'retained',
    value: { value: null },
    error: { value: null },
    loading: { value: false },
    dirty: { value: false },
    restoredGeneration: () => 0,
    admitLoads: vi.fn(() => ({ owner: Symbol(), generation: 1 })),
    reloadSummaries: vi.fn(async () => {}),
    takeRecoveredEdits: () => [],
    revert: vi.fn(async () => true)
  }
  const props: SpatialProps = {
    kind: 'world',
    path: 'worlds/revert',
    viewState: {},
    context: null,
    resource: resource as unknown as WorldPreviewResource,
    worldRenderDistance: 8
  }
  let handle: EditorPaneHandle | undefined
  const [readProps, setProps] = createSignal(props)
  const model: SpatialPaneModel = {
    createSource: createWorldStudioSource as CreateSpatialSource,
    props: readProps,
    commands: {
      isCurrent: () => true,
      clipboard: createVoxelClipboardStore(),
      persist() {},
      openPath() {},
      openSource() {},
      connect(next) {
        handle = next
        return () => {
          handle = undefined
        }
      }
    }
  }
  function Probe() {
    const runtime = useSpatialRuntime(model)
    return <span>{runtime.source.loading() ?? 'ready'}</span>
  }
  const view = renderProbe(Probe)
  return {
    resource,
    view,
    handle: () => handle,
    replace(next: WorldPreviewResource) {
      setProps({ ...props, resource: next })
    }
  }
}

it.each(['close', 'replace'] as const)(
  'settles an admitted World Revert when its pane is %s during metadata reload',
  async retirement => {
    const f = worldRevertFixture()
    let complete!: () => void
    const pending = new Promise<void>(resolve => {
      complete = resolve
    })
    try {
      await vi.waitFor(() => {
        flush()
        expect(f.handle()).toBeDefined()
        expect(f.resource.reloadSummaries).toHaveBeenCalledOnce()
      })
      f.resource.reloadSummaries.mockReturnValueOnce(pending)
      const reverted = f.handle()!.revert!()
      await vi.waitFor(() => expect(f.resource.reloadSummaries).toHaveBeenCalledTimes(2))
      const replacementRevert = vi.fn(async () => true)
      if (retirement === 'close') f.view.unmount()
      else
        f.replace({
          ...f.resource,
          reloadSummaries: vi.fn(async () => {}),
          revert: replacementRevert
        } as unknown as WorldPreviewResource)
      await expect(reverted).resolves.toBe(true)
      expect(f.resource.revert).toHaveBeenCalledOnce()
      expect(replacementRevert).not.toHaveBeenCalled()
    } finally {
      complete()
      f.view.unmount()
    }
  }
)

it('preserves an admitted World Revert failure when the pane closes', async () => {
  const f = worldRevertFixture()
  let reject!: (cause: Error) => void
  try {
    await vi.waitFor(() => {
      flush()
      expect(f.handle()).toBeDefined()
    })
    f.resource.revert.mockReturnValueOnce(
      new Promise<boolean>((_resolve, fail) => {
        reject = fail
      })
    )
    const reverted = f.handle()!.revert!()
    await vi.waitFor(() => expect(f.resource.revert).toHaveBeenCalledOnce())
    f.view.unmount()
    const failure = new Error('Revert failed')
    const rejected = expect(reverted).rejects.toBe(failure)
    reject(failure)
    await rejected
    expect(f.resource.reloadSummaries).toHaveBeenCalledOnce()
  } finally {
    f.view.unmount()
  }
})

it('reloads the block library and its textures when the vanilla release changes', async () => {
  const f = fixture()
  await f.attach()
  const loads = catalogLoads.mock.calls.length
  const clear = vi.spyOn(f.runtime().studio.textures, 'clear')
  previewReleaseChanged()
  await vi.waitFor(() => {
    flush()
    expect(catalogLoads.mock.calls.length).toBe(loads + 1)
  })
  // The library is unchanged, yet the same references now name other images.
  await vi.waitFor(() => {
    flush()
    expect(clear).toHaveBeenCalled()
  })
})

it('opens with a structure that cannot be read', async () => {
  const f = fixture()
  f.props.resource = {
    ...f.resource,
    value: { value: null },
    error: { value: 'Not a structure' }
  } as never
  const view = await f.attach()
  await opens(() => (f.runtime().isReady() ? null : 'closed'))
  view.unmount()
})

it('opens without a block library', async () => {
  catalogLoads.mockRejectedValueOnce(new Error('no vanilla release'))
  const f = fixture()
  const view = await f.attach()
  await opens(() => (f.runtime().isReady() ? null : 'closed'))
  view.unmount()
})

it('opens while the project is still indexed', async () => {
  const f = fixture()
  f.props.context = { indexReady: () => false } as never
  const view = renderProbe(() => {
    const runtime = useSpatialRuntime(f.model)
    return <span>{runtime.isReady() ? 'open' : 'closed'}</span>
  })
  await opens(() => view.queryByText('closed'))
  expect(view.getByText('open')).toBeTruthy()
  expect(catalogLoads).not.toHaveBeenCalled()
  view.unmount()
})
