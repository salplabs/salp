import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  packModelInstances,
  writeRectQuad,
  type VoxelGpuMesh,
  type WorldBlockLibrary
} from '@salplabs/ide-runtime/protocol'
import { createVoxelRenderer, type RegionUpload, type VoxelRenderer } from './voxelRenderer'
import type { BlockTextureStore } from './blockTextures'
import type { TerrainSectionInput } from './voxelTerrain'

// WebGL terrain has its own tests; here it records what the renderer sends.
const terrainCalls = vi.hoisted(() => ({
  sections: new Map<string, unknown>(),
  removed: [] as string[]
}))
vi.mock('./voxelTerrain', async () => {
  const three = await import('@salplabs/scene')
  return {
    createVoxelTerrain: () => ({
      begin() {},
      draw() {},
      frustum: new three.Frustum(),
      viewProjection: new three.Matrix4(),
      set: (key: string, input: unknown) => terrainCalls.sections.set(key, input),
      remove: (key: string) => {
        terrainCalls.removed.push(key)
        terrainCalls.sections.delete(key)
      },
      animating: () => false,
      stats: () => ({ sections: 0, drawn: 0, culled: 0, quads: 0, drawCalls: 0 }),
      heldBytes: () => 0,
      dispose() {}
    })
  }
})

const shape = vi.fn(() => ({
  update: vi.fn<import('@salplabs/pyrosome/world').BlockShape['update']>(),
  instances: vi.fn((_x: number, _y: number, _z: number, _capacity: number) => ({
    update: vi.fn<import('@salplabs/pyrosome/world').BlockBatch['update']>(),
    draw: vi.fn(),
    dispose: vi.fn()
  })),
  dispose: vi.fn()
}))
let loseDevice: () => void
const duringOpen = vi.fn<() => void>()
const releasePass = vi.fn()
const restPass = vi.fn()
vi.mock('@salplabs/pyrosome/world', async importOriginal => ({
  ...(await importOriginal<typeof import('@salplabs/pyrosome/world')>()),
  openWorld: async (_canvas: HTMLCanvasElement, lost: () => void) => {
    loseDevice = lost
    duringOpen()
    return {
      maxLayers: 4,
      shape,
      end() {},
      rest: restPass,
      dispose: releasePass
    }
  }
}))

const stone = { name: 'minecraft:stone', states: {}, version: 1 }
const modelBlock = { name: 'example:model', states: {}, version: 1 }
const library: WorldBlockLibrary = {
  blocks: {},
  textures: {},
  diagnostics: [],
  blockModels: {
    'example:model': {
      components: {
        'minecraft:geometry': 'geometry.example',
        'minecraft:material_instances': {
          '*': { texture: 'textures/custom/model', render_method: 'opaque' }
        }
      }
    }
  },
  geometries: {
    'geometry.example': {
      'minecraft:geometry': [
        {
          description: { identifier: 'geometry.example', texture_width: 16, texture_height: 16 },
          bones: [{ name: 'root', cubes: [{ origin: [-8, 0, -8], size: [16, 8, 16], uv: [0, 0] }] }]
        }
      ]
    }
  }
}

/** Seven north faces in a row: six of stone, then the model block's fallback. */
function quads(): Uint32Array {
  const out = new Uint32Array(7 * 4)
  for (let face = 0; face < 7; face++)
    writeRectQuad(out, face, 4, Int16Array.of(0, face * 16, 0, 16, 16), Uint8Array.of(0xff), 0)
  return out
}

function upload(key: string, count = 16): RegionUpload {
  const mesh: VoxelGpuMesh = {
    quads: quads(),
    groups: [
      {
        paletteIndex: 0,
        direction: 'north',
        materialClass: 0,
        color: 0x808080,
        firstQuad: 0,
        quadCount: 6
      },
      {
        paletteIndex: 1,
        direction: 'north',
        materialClass: 0,
        color: 0x808080,
        firstQuad: 6,
        quadCount: 1
      }
    ],
    modelInstances: packModelInstances(
      Array.from({ length: count }, (_, index) => ({ x: index - 2, y: 3, z: 4, paletteIndex: 1 }))
    )
  }
  return { key, origin: { x: 32, y: 64, z: -16 }, mesh, palette: [stone, modelBlock] }
}

function terrainOf(key: string) {
  return terrainCalls.sections.get(key) as TerrainSectionInput | undefined
}

describe('voxel renderer model batching', () => {
  let renderer: VoxelRenderer | undefined
  beforeEach(() => {
    vi.stubGlobal('window', { devicePixelRatio: 1 })
    vi.stubGlobal(
      'requestAnimationFrame',
      vi.fn(() => 1)
    )
    vi.stubGlobal('cancelAnimationFrame', vi.fn())
    vi.stubGlobal('document', {
      createElement: () => ({
        width: 0,
        height: 0,
        getContext: () => ({
          clearRect() {},
          drawImage() {},
          getImageData: () => ({ data: new Uint8ClampedArray(64 * 64 * 4) })
        })
      })
    })
  })
  afterEach(() => {
    renderer?.dispose()
    shape.mockClear()
    releasePass.mockClear()
    restPass.mockClear()
    renderer = undefined
    terrainCalls.sections.clear()
    terrainCalls.removed.length = 0
    vi.unstubAllGlobals()
  })

  async function create(isShown = () => true) {
    renderer = await createVoxelRenderer({
      isShown,
      canvas: new EventTarget() as HTMLCanvasElement,
      textures: {
        load: async () => null,
        loadModel: async () => null
      } as unknown as BlockTextureStore,
      library: () => library
    })
    return renderer
  }

  it.each([
    ['complete', { key: 'k', pixels: new Uint8Array(4 * 64 * 64), size: 64, tint: 'none' }, []],
    [
      'missing',
      null,
      [
        { kind: 'texture', name: 'textures/custom/model' },
        { kind: 'block', name: 'minecraft:stone' }
      ]
    ]
  ])('tells once what %s textures leave as placeholders', async (_, texture, told) => {
    const onMissing = vi.fn()
    renderer = await createVoxelRenderer({
      canvas: new EventTarget() as HTMLCanvasElement,
      textures: {
        load: async () => texture,
        loadModel: async () => texture,
        missing: ({ name }: { name: string }) => ({ kind: 'block', name })
      } as unknown as BlockTextureStore,
      library: () => library,
      onMissing
    })
    renderer.setRegion(upload('first'))
    renderer.setRegion(upload('second'))
    await Promise.resolve()
    expect(onMissing.mock.calls.map(([asset]) => asset)).toEqual(told)
    renderer.removeRegion('first')
    expect(onMissing).toHaveBeenCalledTimes(told.length)

    const stoneOnly = upload('second')
    stoneOnly.mesh.modelInstances = undefined
    stoneOnly.mesh.groups = stoneOnly.mesh.groups.slice(0, 1)
    renderer.setRegion(stoneOnly)
    if (!texture) expect(onMissing).toHaveBeenLastCalledWith(null, onMissing.mock.calls[0]![1])
    renderer.clearRegions()
    if (!texture) expect(onMissing).toHaveBeenLastCalledWith(null, onMissing.mock.calls[1]![1])

    onMissing.mockClear()
    renderer.setRegion(upload('again'))
    expect(onMissing.mock.calls.map(([asset]) => asset)).toEqual(told)
    renderer.refreshMaterials()
    renderer.clearRegions()
    onMissing.mockClear()
    await Promise.resolve()
    expect(onMissing).not.toHaveBeenCalled()
  })

  it('replaces a device lost before the world finishes opening', async () => {
    duringOpen.mockImplementationOnce(() => loseDevice())
    const render = await create()
    expect(releasePass).toHaveBeenCalledOnce()
    render.setRegion(upload('first'))
    expect(shape).toHaveBeenCalledOnce()
    render.dispose()
    expect(releasePass).toHaveBeenCalledTimes(2)
  })

  it('restores only the latest uploads when edits arrive during device replacement', async () => {
    const render = await create()
    render.setRegion(upload('removed'))
    render.setRegion(upload('changed'))
    loseDevice()
    render.removeRegion('removed')
    render.setRegion(upload('changed', 17))
    expect(shape).toHaveBeenCalledOnce()
    await vi.waitFor(() => expect(shape).toHaveBeenCalledTimes(2))
    expect(releasePass).toHaveBeenCalledOnce()
    expect(shape.mock.results[1]!.value.instances).toHaveBeenCalledOnce()
    expect(shape.mock.results[1]!.value.instances).toHaveBeenCalledWith(32, 64, -16, 17)
    expect(render.regionKeys()).toEqual(['changed'])
  })
  it('releases the replacement pass if the viewport closes during recovery', async () => {
    const render = await create()
    render.setRegion(upload('closing'))
    loseDevice()
    render.dispose()
    await vi.waitFor(() => expect(releasePass).toHaveBeenCalledTimes(2))
    expect(shape).toHaveBeenCalledOnce()
  })

  it('gives up the memory of its frames, but not of a device that is gone', async () => {
    const render = await create()
    render.park()
    expect(restPass).toHaveBeenCalledOnce()
    loseDevice()
    render.park()
    expect(restPass).toHaveBeenCalledOnce()
  })

  it('keeps late region uploads from recreating hidden frame targets', async () => {
    let shown = true
    const render = await create(() => shown)
    render.requestRender()
    shown = false
    render.park()
    expect(cancelAnimationFrame).toHaveBeenCalledWith(1)
    vi.mocked(requestAnimationFrame).mockClear()
    render.setRegion(upload('late'))
    expect(requestAnimationFrame).not.toHaveBeenCalled()
    shown = true
    render.requestRender()
    expect(requestAnimationFrame).toHaveBeenCalledOnce()
  })

  it('reports how many bytes its blocks hold', async () => {
    const render = await create()
    const empty = render.park()
    const block = upload('block')
    render.setRegion(block)
    const { quads, modelInstances } = block.mesh
    const [vertices, indices] = shape.mock.results[0]!.value.update.mock.calls[0]!
    const geometry = vertices.byteLength + indices.byteLength
    const uploadBytes =
      quads.byteLength + modelInstances!.cells.byteLength + modelInstances!.runs.byteLength
    expect(render.park() - empty).toBe(
      uploadBytes + 2 * (geometry + modelInstances!.cells.byteLength)
    )
    render.removeRegion('block')
    expect(render.park() - empty).toBe(geometry)
    render.refreshMaterials()
    expect(render.park()).toBe(empty)
  })

  it('projects all handles with one layout read and keeps zoom rays independent', async () => {
    const rect = vi.fn(() => ({ left: 10, top: 20, width: 200, height: 200 }))
    renderer = await createVoxelRenderer({
      canvas: { getBoundingClientRect: rect } as unknown as HTMLCanvasElement,
      textures: {} as BlockTextureStore
    })
    const a = new renderer.three.Group(),
      b = new renderer.three.Group()
    a.position.set(0, 0, -10)
    b.position.set(4, 0, -10)
    expect(renderer.nearestHandle([a, b], 110, 120, 14)).toBe(a)
    expect(rect).toHaveBeenCalledOnce()
    renderer.setOrthographic(true)
    const center = renderer.screenRay(110, 120)
    const side = renderer.screenRay(160, 120)
    expect(center.origin.x).toBeCloseTo(0)
    expect(side.origin.x).toBeCloseTo(5)
    expect(center.direction.z).toBeCloseTo(-1)
  })

  it('samples continuous HUD updates and reports the final rolling second after a fast orbit', async () => {
    const stats = vi.fn()
    let active = true
    renderer = await createVoxelRenderer({
      canvas: new EventTarget() as HTMLCanvasElement,
      textures: {} as BlockTextureStore,
      onFrame: () => active,
      onStats: stats
    })
    renderer.requestRender()
    const frame = vi.mocked(requestAnimationFrame).mock.calls[0]![0]
    for (let i = 0; i < 300; i++) frame(1 + i * 5)
    active = false
    frame(1501)
    expect(stats.mock.calls.length).toBeLessThan(12)
    expect(stats.mock.lastCall![0].fps).toBe(201)
  })

  it('sends terrain quads without the replaced fallback and shares model geometry', async () => {
    const render = await create()
    const first = upload('first')
    render.setRegion(first)
    render.setRegion(upload('second'))
    const terrain = terrainOf('first')!
    // The model's fallback quad is dropped; stone keeps its records with a
    // material in the high half of word 1.
    expect(terrain.quads.length).toBe(6 * 4)
    expect(terrain.solid).toBe(6)
    expect(terrain.cutout).toBe(0)
    const material = terrain.quads[1]! >>> 16
    expect(material).toBeGreaterThan(0)
    for (let quad = 0; quad < 6; quad++) {
      expect(terrain.quads[quad * 4]).toBe(first.mesh.quads[quad * 4])
      expect(terrain.quads[quad * 4 + 1]! >>> 16).toBe(material)
    }
    expect(terrain.origin).toEqual({ x: 32, y: 64, z: -16 })
    // Six 16×16 north faces at z = 0 starting at x = 0, in block units.
    expect(terrain.bounds).toEqual([32, 64, -16, 38, 65, -16])
    expect(terrain.cell).toBeUndefined()
    expect(shape).toHaveBeenCalledOnce()
    const block = shape.mock.results[0]!.value
    expect(block.update).toHaveBeenCalledOnce()
    expect(block.update.mock.calls[0]![0].byteLength).toBe(24 * 28)
    expect(block.instances).toHaveBeenCalledTimes(2)
    expect(block.instances).toHaveBeenCalledWith(32, 64, -16, 16)
    const cells = block.instances.mock.results[0]!.value.update.mock.calls[0]![0]
    expect(cells.byteLength).toBe(16 * 6)
    expect([...cells.slice(0, 3)]).toEqual([-2, 3, 4])
  })

  it('adds no scene objects for terrain-only regions and keeps solid empty sections', async () => {
    const render = await create()
    const plain = upload('plain')
    plain.mesh.modelInstances = undefined
    render.setRegion(plain)
    expect(shape).not.toHaveBeenCalled()
    // All seven quads stay, reusing the transport array in place.
    expect(terrainOf('plain')!.quads).toBe(plain.mesh.quads)
    expect(terrainOf('plain')!.solid).toBe(7)
    expect(terrainOf('plain')!.cutout).toBe(0)
    const solid: RegionUpload = {
      key: 'solid',
      origin: { x: 0, y: 0, z: 0 },
      mesh: { quads: new Uint32Array(), groups: [] },
      palette: [],
      section: { x: 0, y: 1, z: 0, visibility: 0 }
    }
    render.setRegion(solid)
    expect(terrainOf('solid')!.quads.length).toBe(0)
    expect(terrainOf('solid')!.cell).toEqual({ x: 0, y: 1, z: 0, visibility: 0 })
    expect(render.regionKeys()).toContain('solid')
    // Empty sections that see through every face are dropped.
    render.setRegion({ ...solid, section: { x: 0, y: 1, z: 0, visibility: (1 << 15) - 1 } })
    expect(render.regionKeys()).not.toContain('solid')
    expect(terrainOf('solid')).toBeUndefined()
  })

  it('merges sparse state variants into one mesh instead of creating a draw object per variant', async () => {
    const render = await create()
    const input = upload('sparse', 6)
    input.palette = [stone, modelBlock, { ...modelBlock, states: { 'example:variant': 1 } }]
    input.mesh.modelInstances = packModelInstances(
      Array.from({ length: 6 }, (_, index) => ({
        x: index - 2,
        y: 3,
        z: 4,
        paletteIndex: index < 3 ? 1 : 2
      }))
    )
    render.setRegion(input)
    expect(shape).toHaveBeenCalledOnce()
    const block = shape.mock.results[0]!.value
    expect(block.update.mock.calls[0]![0].byteLength).toBe(6 * 24 * 28)
    expect(block.instances).toHaveBeenCalledWith(32, 64, -16, 0)
  })

  it('disposes region buffers while preserving shared model geometry until refresh', async () => {
    const render = await create()
    render.setRegion(upload('first'))
    render.setRegion(upload('second'))
    const block = shape.mock.results[0]!.value
    render.removeRegion('first')
    expect(block.instances.mock.results[0]!.value.dispose).toHaveBeenCalledOnce()
    expect(block.dispose).not.toHaveBeenCalled()
    expect(terrainOf('first')).toBeUndefined()
    render.refreshMaterials()
    expect(block.instances.mock.results[1]!.value.dispose).toHaveBeenCalledOnce()
    expect(block.dispose).toHaveBeenCalledOnce()
    expect(render.regionKeys()).toEqual(['second'])
    expect(shape).toHaveBeenCalledTimes(2)
  })

  it('reuses instance GPU allocations for edits and shrinkage', async () => {
    const render = await create()
    const original = upload('edit')
    render.setRegion(original)
    const block = shape.mock.results[0]!.value
    const batch = block.instances.mock.results[0]!.value
    const cells = batch.update.mock.calls[0]![0]
    expect(batch.update).toHaveBeenCalledWith(cells, 0, 48)
    render.setRegion(upload('edit'))
    expect(batch.update).toHaveBeenCalledOnce()
    const edited = upload('edit', 15)
    writeRectQuad(edited.mesh.quads, 0, 4, Int16Array.of(0, -16, 0, 16, 16), Uint8Array.of(0xff), 0)
    edited.mesh.modelInstances!.cells[2 * 3 + 1]!++
    render.setRegion(edited)
    expect(terrainOf('edit')!.bounds[0]).toBe(31)
    expect(block.instances).toHaveBeenCalledOnce()
    expect(batch.update).toHaveBeenCalledTimes(2)
    expect(batch.update.mock.calls[1]![0]).toBe(cells)
    expect(batch.update).toHaveBeenLastCalledWith(cells, 6, 9)
  })

  it('replaces only exhausted instance buffers and removes obsolete model batches', async () => {
    const render = await create()
    render.setRegion(upload('grow', 8))
    const block = shape.mock.results[0]!.value
    render.setRegion(upload('grow', 17))
    expect(block.instances).toHaveBeenCalledTimes(2)
    expect(block.update).toHaveBeenCalledOnce()
    expect(block.instances.mock.results[0]!.value.dispose).toHaveBeenCalledOnce()
    render.setRegion(upload('grow', 2))
    expect(block.instances.mock.results[1]!.value.dispose).toHaveBeenCalledOnce()
    expect(block.dispose).toHaveBeenCalledOnce()
    expect(shape.mock.results[1]!.value.instances).toHaveBeenCalledWith(32, 64, -16, 0)
  })
})
