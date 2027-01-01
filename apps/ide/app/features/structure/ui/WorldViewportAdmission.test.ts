import { afterEach, expect, it, vi } from 'vitest'
import { createLifetime, type Lifetime } from '~/runtime/owner'
import { whenSettled } from '~/runtime/settled'
import {
  createVoxelClipboardBinding,
  createVoxelClipboardStore
} from '~/shared/voxelClipboardModel'
import { createVoxelStudio } from '~/features/voxel-studio/engine/createVoxelStudio'
import type { VoxelStudioSource } from '~/features/voxel-studio/engine/studioSource'

const rendererState = vi.hoisted(() => ({
  onFrame: undefined as ((delta: number) => boolean) | undefined,
  moving: false,
  position: { x: 512, y: 72, z: 512 }
}))
const pose = vi.hoisted(() => ({
  view: 'perspective',
  position: { x: 512, y: 72, z: 512 },
  target: { x: 500, y: 64, z: 500 },
  yaw: 0,
  pitch: 0,
  zoom: 16,
  speed: 18
}))
vi.mock('~/features/voxel-studio/engine/voxelRenderer', () => ({
  createVoxelRenderer: vi.fn(async (options: { onFrame: (delta: number) => boolean }) => {
    rendererState.onFrame = options.onFrame
    return {
      requestRender() {},
      setAtmosphere() {},
      resize() {},
      dispose() {},
      refreshMaterials() {}
    }
  })
}))
vi.mock('~/features/voxel-studio/engine/navigation', () => ({
  createNavigation: () => ({
    ...pose,
    get position() {
      return rendererState.position
    },
    restore: () => true,
    snapshot: () => pose,
    frame: () => rendererState.moving,
    dispose() {}
  })
}))
vi.mock('~/features/voxel-studio/engine/overlays', () => ({
  createOverlays: () => ({
    setAnnotations() {},
    setSelection() {},
    setGrid() {},
    beforeRender() {},
    dispose() {}
  })
}))

afterEach(() => {
  rendererState.onFrame = undefined
  rendererState.moving = false
  rendererState.position = { ...pose.position }
  vi.restoreAllMocks()
})

async function restoreStudio(owner: Lifetime, update: NonNullable<VoxelStudioSource['update']>) {
  const source: VoxelStudioSource = {
    kind: 'world',
    editable: () => true,
    loading: () => null,
    error: () => null,
    revision: () => 0,
    limits: () => ({ min: { x: -1000, y: -64, z: -1000 }, max: { x: 1000, y: 319, z: 1000 } }),
    contentBounds: () => null,
    planeY: () => 64,
    blockAt: () => null,
    isSolid: () => false,
    canEdit: () => true,
    readBox: async () => [],
    apply: async () => 0,
    undo: async () => false,
    redo: async () => false,
    canUndo: () => false,
    canRedo: () => false,
    attach: () => () => {},
    update,
    usedBlocks: () => []
  }
  const studio = owner.run(() =>
    createVoxelStudio({
      source,
      viewState: { studio: { camera: pose } },
      textureContext: () => null,
      library: () => null,
      libraryReady: () => null,
      world: true,
      clipboard: createVoxelClipboardBinding(createVoxelClipboardStore())
    })
  )
  studio.setViewport(document.createElement('div'))
  studio.setCanvas(document.createElement('canvas'))
  await vi.waitFor(() => expect(studio.ready()).toBe(true))
  await whenSettled()
}

it('admits a restored stationary camera without waiting for the periodic streaming frame throttle', async () => {
  vi.spyOn(performance, 'now').mockReturnValue(50)
  const update = vi.fn(),
    owner = createLifetime(null)
  try {
    await restoreStudio(owner, update)
    // Restoring a camera has no framing animation; an on-demand renderer may
    // produce only this one frame while the throttle still excludes updates.
    expect(rendererState.onFrame?.(0)).toBe(false)
    expect(update).toHaveBeenCalledExactlyOnceWith(pose.position)
  } finally {
    owner.dispose()
  }
})

it('admits the final changed camera pose when navigation stops inside the streaming throttle', async () => {
  let now = 50
  vi.spyOn(performance, 'now').mockImplementation(() => now)
  const update = vi.fn(),
    owner = createLifetime(null)
  try {
    await restoreStudio(owner, update)
    rendererState.moving = true
    rendererState.position = { x: 160, y: 72, z: 160 }
    now = 300
    expect(rendererState.onFrame?.(0.1)).toBe(true)
    expect(update).toHaveBeenLastCalledWith(rendererState.position)
    rendererState.position = { x: 8, y: 72, z: 8 }
    now = 360
    expect(rendererState.onFrame?.(0.06)).toBe(true)
    expect(update).toHaveBeenCalledTimes(2)
    rendererState.moving = false
    now = 376
    expect(rendererState.onFrame?.(0.016)).toBe(false)
    expect(update).toHaveBeenLastCalledWith({ x: 8, y: 72, z: 8 })
    expect(update).toHaveBeenCalledTimes(3)
    // Material/region renders at the settled pose must not restart streaming.
    now = 400
    rendererState.onFrame?.(0)
    now = 700
    rendererState.onFrame?.(0)
    expect(update).toHaveBeenCalledTimes(3)
  } finally {
    owner.dispose()
  }
})
