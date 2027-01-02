// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { editorServices } from '../../../../test/editorServices'
import { EditorResourceRegistry } from '~/workbench/resources/editorResourceStore'
import { acquireStructureResource } from '~/features/structure/structureResource'
import { createStructureStudioSource } from '../adapters/structureStudioSourceModel'
import { setContext } from '@solidjs/signals'
import { ViewShown } from '@salplabs/ui/view-shown'
import { Cell } from '~/shared/cell'
import { useToast } from '~/shell/notifications/useToast'
import { whenSettled } from '~/shared/settled'
import { flushPromises, mountOwner } from '../../../../test/owner'
import type { StudioEdit } from './studioTypes'
import { PartialVoxelEditError, type VoxelStudioSource } from './studioSource'
import { createVoxelClipboardStore } from '~/workbench/editor/voxelClipboardModel'
import { createVoxelStudio, type VoxelStudio } from './createVoxelStudio'

vi.mock('~/features/shared/vanillaModelCatalog', () => ({
  loadVanillaModelCatalog: async () => {}
}))
vi.mock('./voxelRenderer', () => ({
  createVoxelRenderer: async () => {
    const three = await import('@salplabs/scene')
    const perspective = new three.PerspectiveCamera()
    return {
      three,
      perspective,
      camera: perspective,
      orthographic: new three.OrthographicCamera(),
      overlays: new three.Group(),
      size: { width: 100, height: 100 },
      nearestHandle: () => undefined,
      screenRay: (x: number) => ({ origin: { x, y: 5, z: 1 }, direction: { x: 0, y: -1, z: 0 } }),
      setAtmosphere: vi.fn(),
      requestRender: vi.fn(),
      resize: vi.fn(),
      dispose: vi.fn(),
      setOrthographic: vi.fn()
    }
  }
}))

let app: ReturnType<typeof mountOwner> | null = null

const message = () => useToast().snapshot().at(-1)

afterEach(() => {
  useToast().clear()
  app?.unmount()
  app = null
  vi.unstubAllGlobals()
})

function mountStudio(
  viewState: Record<string, unknown> = {},
  loading: () => string | null = () => null
) {
  // Surface sampling misses this buried cell; the authoritative read does not.
  const historyGeneration = new Cell(0)
  const source = {
    kind: 'world',
    editable: () => true,
    loading,
    error: () => null,
    revision: () => 0,
    historyGeneration,
    history: () => ({ index: 0, entries: [] }),
    blockAt: () => null,
    canEdit: (_cell: { x: number }): boolean => true,
    apply: vi.fn(async (_edits: StudioEdit[]) => 1),
    canUndo: (): boolean => false,
    canRedo: (): boolean => false,
    undo: vi.fn(async () => false),
    redo: vi.fn(async () => false),
    limits: () => ({ min: { x: 0, y: 0, z: 0 }, max: { x: 15, y: 15, z: 15 } }),
    contentBounds: () => null,
    planeY: () => 0,
    isSolid: () => false,
    readBox: async (): ReturnType<VoxelStudioSource['readBox']> => [],
    attach: () => () => {},
    usedBlocks: () => []
  } satisfies VoxelStudioSource
  const clipboard = createVoxelClipboardStore()
  const shown = new Cell(true)
  let studio!: VoxelStudio
  app = mountOwner(() => {
    setContext(ViewShown, () => shown.value)
    studio = createVoxelStudio({
      source,
      viewState,
      textureContext: () => null,
      library: () => null,
      clipboard
    })
  })
  studio.setSelection({ min: { x: 1, y: 1, z: 1 }, max: { x: 1, y: 1, z: 1 } })
  return { source, studio, clipboard, shown }
}

describe('world studio commits', () => {
  it('updates paste availability when another pane copies or the project closes', async () => {
    const { studio, clipboard } = mountStudio()
    expect(studio.hasClipboard()).toBe(false)
    clipboard.set({
      size: { x: 1, y: 1, z: 1 },
      blocks: [{ dx: 0, dy: 0, dz: 0, block: { name: 'stone', states: {}, version: 1 } }]
    })
    await whenSettled()
    expect(studio.hasClipboard()).toBe(true)
    clipboard.clear()
    await whenSettled()
    expect(studio.hasClipboard()).toBe(false)
  })

  it('cuts only the box copied before the selection changed', async () => {
    const { studio, source } = mountStudio()
    source.readBox = async () => [
      { x: 1, y: 1, z: 1, block: { name: 'stone', states: {}, version: 1 } }
    ]
    const cutting = studio.cutSelection()
    const next = { x: 4, y: 5, z: 6 }
    studio.setSelection({ min: next, max: next })
    expect(await cutting).toBe(true)
    expect(source.apply).toHaveBeenCalledWith(
      [{ x: 1, y: 1, z: 1, block: null, voxelData: {} }],
      undefined,
      'Delete'
    )
    expect(studio.persistTransientState().selection).toEqual({ min: next, max: next })
  })

  it('keeps the selected fill boundary when leaving Select until Escape', async () => {
    const { studio } = mountStudio()
    studio.setTool('select')
    await whenSettled()
    const before = studio.persistTransientState().selection
    expect(before).not.toBeNull()
    studio.setTool('fill')
    await whenSettled()
    expect(studio.persistTransientState().selection).toEqual(before)
    studio.onKeyDown(new KeyboardEvent('keydown', { key: 'Escape' }))
    expect(studio.persistTransientState().selection).toBeNull()
  })

  it('looks from the same place when its tab opens in another pane', async () => {
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe() {}
        disconnect() {}
      }
    )
    const open = async (viewState?: Record<string, unknown>) => {
      const { studio } = mountStudio(viewState)
      studio.setCanvas(document.createElement('canvas'))
      studio.setViewport(document.createElement('div'))
      await vi.waitFor(() => expect(studio.ready(), message()?.title).toBe(true))
      return studio
    }
    const first = await open()
    first.camera.frameBox({ min: { x: 3, y: 4, z: 5 }, max: { x: 9, y: 9, z: 9 } })
    const left = first.persistTransientState()
    app!.unmount()
    const second = await open({ studio: left })
    expect(second.persistTransientState().camera).toEqual(left.camera)
  })

  it('still frames the content when its tab was left while it loaded', async () => {
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe() {}
        disconnect() {}
      }
    )
    const { studio } = mountStudio({}, () => 'Loading')
    studio.setCanvas(document.createElement('canvas'))
    studio.setViewport(document.createElement('div'))
    await vi.waitFor(() => expect(studio.ready()).toBe(true))
    expect(studio.persistTransientState().camera ?? null).toBeNull()
  })

  it('ignores other pointers and stops extending a canceled selection drag', async () => {
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe() {}
        disconnect() {}
      }
    )
    const { studio } = mountStudio()
    const canvas = document.createElement('canvas')
    studio.setTool('select')
    studio.setCanvas(canvas)
    studio.setViewport(document.createElement('div'))
    await flushPromises()
    await vi.waitFor(() => expect(studio.ready(), message()?.title).toBe(true))
    const press = (clientX: number) =>
      canvas.dispatchEvent(new PointerEvent('pointerdown', { pointerId: 1, clientX }))
    const send = (type: string, pointerId: number, clientX: number) =>
      window.dispatchEvent(new PointerEvent(type, { pointerId, clientX }))
    const selection = () => studio.persistTransientState().selection
    press(2)
    send('pointermove', 1, 4)
    expect(selection()?.max.x).toBe(4)
    send('pointercancel', 1, 4)
    send('pointermove', 1, 7)
    expect(selection()?.max.x).toBe(4)
    press(5)
    canvas.dispatchEvent(new PointerEvent('pointerdown', { pointerId: 2, clientX: 9 }))
    send('pointermove', 2, 9)
    expect(selection()?.max.x).toBe(5)
    send('pointerup', 2, 9)
    send('pointermove', 1, 6)
    send('pointerup', 1, 6)
    expect(selection()?.max.x).toBe(6)
  })

  it('cancels a stroke before releasing the pointer in another tab', async () => {
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe() {}
        disconnect() {}
      }
    )
    const { studio, source, shown } = mountStudio()
    const canvas = document.createElement('canvas')
    studio.setSelection(null)
    studio.setTool('pencil')
    studio.chooseBlock({ name: 'minecraft:stone', states: {}, version: 1 })
    studio.setCanvas(canvas)
    studio.setViewport(document.createElement('div'))
    await flushPromises()
    await vi.waitFor(() => expect(studio.ready()).toBe(true))
    const send = (type: string, clientX: number, button: number, buttons: number) =>
      (type === 'pointerdown' ? canvas : window).dispatchEvent(
        new PointerEvent(type, { pointerId: 1, clientX, button, buttons })
      )
    send('pointerdown', 2, 0, 1)
    send('pointermove', 4, -1, 1)
    shown.set(false)
    await whenSettled()
    send('pointerup', 4, 0, 0)
    await studio.flush()
    expect(source.apply).not.toHaveBeenCalled()
    shown.set(true)
    await whenSettled()
    send('pointerdown', 9, 0, 1)
    send('pointerup', 9, 0, 0)
    await studio.flush()
    expect(source.apply.mock.calls.map(([edits]) => edits.map(edit => edit.x))).toEqual([[9]])
  })

  it('ends a pencil stroke when the secondary button is released last', async () => {
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe() {}
        disconnect() {}
      }
    )
    const { studio, source } = mountStudio()
    const canvas = document.createElement('canvas')
    studio.setSelection(null)
    studio.setTool('pencil')
    studio.chooseBlock({ name: 'minecraft:stone', states: {}, version: 1 })
    studio.setCanvas(canvas)
    studio.setViewport(document.createElement('div'))
    await flushPromises()
    await vi.waitFor(() => expect(studio.ready()).toBe(true))
    const send = (type: string, clientX: number, button: number, buttons: number) =>
      (type === 'pointerdown' ? canvas : window).dispatchEvent(
        new PointerEvent(type, { pointerId: 1, clientX, button, buttons })
      )
    send('pointerdown', 2, 0, 1)
    send('pointermove', 4, -1, 1)
    send('pointermove', 4, 2, 3)
    send('pointermove', 4, 0, 2)
    send('pointermove', 7, -1, 2)
    send('pointerup', 7, 2, 0)
    send('pointermove', 9, -1, 0)
    send('pointerdown', 9, 0, 1)
    send('pointerup', 9, 0, 0)
    await studio.flush()
    expect(source.apply.mock.calls.map(([edits]) => edits.map(edit => edit.x))).toEqual([
      [2, 3, 4],
      [9]
    ])
  })

  it('keeps a chest at the right edge when ArrowRight and Enter would move it outside', async () => {
    const { studio, source } = mountStudio()
    const cell = { x: source.limits().max.x, y: 1, z: 1 }
    const chest = { name: 'minecraft:chest', states: {}, version: 1 }
    source.canEdit = ({ x }) => x <= cell.x
    source.readBox = async () => [
      { ...cell, block: chest, voxelData: { positionData: [10, 0, 0] } }
    ]
    studio.setSelection({ min: cell, max: cell })
    await studio.moveSelection()
    for (const key of ['ArrowRight', 'Enter']) {
      await whenSettled()
      studio.onKeyDown(new KeyboardEvent('keydown', { key }))
    }
    await flushPromises()
    expect(source.apply).not.toHaveBeenCalled()
    expect(studio.persistTransientState().selection).toEqual({ min: cell, max: cell })
    expect(studio.placement()?.anchor.x).toBe(cell.x + 1)
    expect(message()?.title).toContain('editable area')
  })

  it('puts a pasted or clicked placement under the pointer', async () => {
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe() {}
        disconnect() {}
      }
    )
    const { studio, source } = mountStudio()
    const canvas = document.createElement('canvas')
    studio.setCanvas(canvas)
    studio.setViewport(document.createElement('div'))
    await vi.waitFor(() => expect(studio.ready(), message()?.title).toBe(true))
    const block = { name: 'minecraft:stone', states: {}, version: 1 }
    source.readBox = async () => [{ x: 1, y: 1, z: 1, block }]
    await studio.copySelection()
    canvas.dispatchEvent(new MouseEvent('pointermove', { clientX: 6 }))
    await studio.pasteClipboard()
    await whenSettled()
    expect(studio.placement()).toMatchObject({ follow: true, anchor: { x: 6, y: 0, z: 1 } })

    studio.onKeyDown(new KeyboardEvent('keydown', { key: 'ArrowRight' }))
    await whenSettled()
    canvas.dispatchEvent(new MouseEvent('pointerdown', { clientX: 8 }))
    await whenSettled()
    expect(studio.placement()).toMatchObject({ follow: true, anchor: { x: 8, y: 0, z: 1 } })
  })

  it('moves a disjoint selection without shifting earlier edits for every cleared cell', async () => {
    const { studio, source } = mountStudio()
    const count = 4000
    const block = { name: 'minecraft:stone', states: {}, version: 1 }
    studio.setSelection({ min: { x: 0, y: 0, z: 0 }, max: { x: count - 1, y: 0, z: 0 } })
    source.readBox = async () => Array.from({ length: count }, (_, x) => ({ x, y: 0, z: 0, block }))
    await studio.moveSelection()
    const nudge = new KeyboardEvent('keydown', { key: 'ArrowRight', shiftKey: true })
    for (let x = 0; x < count; x += 8) studio.onKeyDown(nudge)
    await whenSettled()
    const prepend = vi.spyOn(Array.prototype, 'unshift')
    let shifted = 0
    try {
      const operation = studio.commitPlacement()
      shifted = prepend.mock.calls.filter(([edit]) => edit?.block === null).length
      await operation
    } finally {
      prepend.mockRestore()
    }
    const edits = source.apply.mock.calls[0]![0]
    expect(edits).toHaveLength(count * 2)
    expect(edits.slice(0, count).every(edit => edit.block === null && edit.x < count)).toBe(true)
    expect(
      edits.slice(count).every(edit => edit.block?.name === block.name && edit.x >= count)
    ).toBe(true)
    expect(shifted).toBeLessThanOrEqual(1)
  })

  it('stops a history jump on partial redo', async () => {
    const { source, studio } = mountStudio()
    studio.setSelection({ min: { x: 1, y: 0, z: 0 }, max: { x: 3, y: 0, z: 0 } })
    source.apply.mockResolvedValue(3)
    await studio.selectionOps.clear()
    await studio.selectionOps.clear()
    source.canUndo = () => true
    source.canRedo = () => true
    source.undo.mockResolvedValue(true)
    await studio.undo()
    await studio.undo()
    source.redo
      .mockRejectedValueOnce(new PartialVoxelEditError(1, new Error('failed')))
      .mockResolvedValue(true)
    await studio.jumpHistory(2)
    await whenSettled()
    expect(source.redo).toHaveBeenCalledOnce()
    expect(message()).toMatchObject({ color: 'error' })
  })

  it('reports a partial edit failure', async () => {
    const { source, studio } = mountStudio()
    studio.setSelection({ min: { x: 1, y: 0, z: 0 }, max: { x: 2, y: 0, z: 0 } })
    source.apply.mockRejectedValueOnce(new PartialVoxelEditError(1, new Error('write failed')))
    await studio.selectionOps.clear()
    await whenSettled()
    expect(message()).toMatchObject({
      color: 'error',
      title: expect.stringContaining('write failed')
    })
  })

  it('forwards buried-cell erases to the authoritative world adapter', async () => {
    const { source, studio } = mountStudio()
    await studio.selectionOps.clear()
    expect(source.apply).toHaveBeenCalledWith(
      [{ x: 1, y: 1, z: 1, block: null, voxelData: {} }],
      undefined,
      'Delete'
    )
  })

  it('flush waits for queued edits before a caller reverts the resource', async () => {
    const { source, studio } = mountStudio()
    let resolve!: (count: number) => void
    source.apply.mockImplementationOnce(
      () =>
        new Promise<number>(done => {
          resolve = done
        })
    )
    const first = studio.selectionOps.clear()
    const second = studio.selectionOps.clear()
    let flushed = false
    const flush = studio.flush().then(() => {
      flushed = true
    })
    await vi.waitFor(() => expect(source.apply).toHaveBeenCalledTimes(1))
    expect(flushed).toBe(false)
    resolve(1)
    await Promise.all([first, second, flush])
    expect(source.apply).toHaveBeenCalledTimes(2)
    expect(flushed).toBe(true)
  })

  it('serializes undo, painting and redo while flush waits for every mutation', async () => {
    const { source, studio } = mountStudio()
    source.canUndo = () => true
    source.canRedo = () => true
    const order: string[] = []
    let finishUndo!: (value: boolean) => void
    source.undo.mockImplementationOnce(() => {
      order.push('undo')
      return new Promise<boolean>(resolve => {
        finishUndo = resolve
      })
    })
    source.apply.mockImplementation(async () => {
      order.push('paint')
      return 1
    })
    source.redo.mockImplementation(async () => {
      order.push('redo')
      return true
    })
    const undo = studio.undo()
    await vi.waitFor(() => expect(source.undo).toHaveBeenCalledTimes(1))
    const paint = studio.selectionOps.clear()
    const redo = studio.redo()
    let flushed = false
    const flush = studio.flush().then(() => {
      flushed = true
    })
    await Promise.resolve()
    expect(studio.busy()).toBe(true)
    expect(source.apply).not.toHaveBeenCalled()
    expect(source.redo).not.toHaveBeenCalled()
    expect(flushed).toBe(false)
    finishUndo(true)
    await Promise.all([undo, paint, redo, flush])
    expect(order).toEqual(['undo', 'paint', 'redo'])
    expect(studio.busy()).toBe(false)
    expect(flushed).toBe(true)
  })
})

it('commits the latest nudge once when commands run before the next render', async () => {
  const { studio, source } = mountStudio()
  const block = { name: 'minecraft:stone', states: {}, version: 1 }
  source.readBox = async () => [{ x: 1, y: 1, z: 1, block }]
  await studio.duplicateSelection()
  await whenSettled()
  for (const key of ['ArrowRight', 'ArrowRight', 'Enter', 'Enter']) {
    studio.onKeyDown(new KeyboardEvent('keydown', { key }))
  }
  await studio.flush()
  expect(source.apply).toHaveBeenCalledOnce()
  expect(source.apply.mock.calls[0]![0]).toEqual([{ x: 3, y: 1, z: 1, block, voxelData: {} }])
})

it('clears only the uncovered source cells when a move overlaps its destination', async () => {
  const { studio, source } = mountStudio()
  const block = { name: 'minecraft:stone', states: {}, version: 1 }
  studio.setSelection({ min: { x: 1, y: 1, z: 1 }, max: { x: 2, y: 1, z: 1 } })
  source.readBox = async () => [1, 2].map(x => ({ x, y: 1, z: 1, block }))
  await studio.moveSelection()
  studio.onKeyDown(new KeyboardEvent('keydown', { key: 'ArrowRight' }))
  await studio.commitPlacement()
  expect(source.apply).toHaveBeenCalledWith(
    [
      { x: 1, y: 1, z: 1, block: null, voxelData: {} },
      { x: 2, y: 1, z: 1, block, voxelData: {} },
      { x: 3, y: 1, z: 1, block, voxelData: {} }
    ],
    'move',
    'Move'
  )
})

it('jumps to Opened across a stroke and a resize shared by two views', async () => {
  const block = { name: 'minecraft:stone', states: {}, version: 1 }
  const initial = {
    size: { x: 1, y: 1, z: 1 },
    palette: [block],
    primaryBlockIndices: [-1],
    regions: []
  }
  const placed = { ...initial, primaryBlockIndices: [0] }
  const undo = vi.fn().mockResolvedValueOnce(placed).mockResolvedValueOnce(initial)
  const handle = acquireStructureResource(
    'house.mcstructure',
    new EditorResourceRegistry(
      editorServices({
        openMcstructureSession: async () => ({
          preview: async () => initial,
          applyEdits: async () => placed,
          resize: async size => ({ ...placed, size }),
          undo,
          redo: async () => null,
          write: async () => new Uint8Array([0]),
          close: async () => {}
        })
      })
    )
  )
  const { resource } = handle
  try {
    await resource.load(new Uint8Array([0]))
    const view = () =>
      createVoxelStudio({
        source: createStructureStudioSource({
          resource: () => resource,
          editable: () => true,
          layer: () => 'primary'
        }),
        viewState: {},
        textureContext: () => null,
        library: () => null,
        clipboard: createVoxelClipboardStore()
      })
    const views = mountOwner(() => [view(), view()] as const)
    app = views
    const [first, second] = views.value
    await resource.applyEdits([{ x: 0, y: 0, z: 0, paletteIndex: 0 }], 'Place')
    await resource.resize({ x: 2, y: 1, z: 1 })
    await whenSettled()
    expect(resource.studioHistory?.()).toEqual({
      index: 2,
      entries: [{ label: 'Place', count: 1 }, { label: 'Resize' }]
    })
    await second.jumpHistory(0)
    expect(undo).toHaveBeenCalledTimes(2)
    expect(resource.studioHistory?.().index).toBe(0)
    expect(resource.snapshot().value?.preview.primaryBlockIndices).toEqual([-1])
    expect(first.persistTransientState()).not.toHaveProperty('history')
  } finally {
    await resource.close!()
    handle.release()
  }
})
