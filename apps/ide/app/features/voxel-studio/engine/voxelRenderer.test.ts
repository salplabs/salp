import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type * as Three from 'three'
import {
  packModelInstances,
  writeRectQuad,
  type VoxelGpuMesh,
  type WorldBlockLibrary
} from '@salpland/ide-runtime/protocol'
import { createVoxelRenderer, type RegionUpload, type VoxelRenderer } from './voxelRenderer'
import type { BlockTextureStore } from './blockTextures'
import type { TerrainSectionInput } from './voxelTerrain'

// WebGL terrain has its own tests; here it records what the renderer sends.
const terrainCalls = vi.hoisted(() => ({
  sections: new Map<string, unknown>(),
  removed: [] as string[]
}))
vi.mock('./voxelTerrain', async () => {
  const three = await import('three')
  return {
    createVoxelTerrain: () => ({
      proxies: [new three.Object3D(), new three.Object3D()],
      set: (key: string, input: unknown) => terrainCalls.sections.set(key, input),
      remove: (key: string) => {
        terrainCalls.removed.push(key)
        terrainCalls.sections.delete(key)
      },
      stats: () => ({ sections: 0, drawn: 0, culled: 0, quads: 0, drawCalls: 0 }),
      dispose() {}
    })
  }
})

vi.mock('three', async importOriginal => {
  const actual = await importOriginal<typeof import('three')>()
  return {
    ...actual,
    WebGLRenderer: class {
      info = { render: { calls: 0, triangles: 0 } }
      setPixelRatio() {}
      setClearColor() {}
      getContext() {
        return { MAX_ARRAY_TEXTURE_LAYERS: 35071, getParameter: () => 4 }
      }
      render() {}
      setSize() {}
      dispose() {}
      forceContextLoss() {}
    }
  }
})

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

function region(renderer: VoxelRenderer, key: string): Three.Group {
  return renderer.terrain.getObjectByName(`${key} models`) as Three.Group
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
    renderer = undefined
    terrainCalls.sections.clear()
    terrainCalls.removed.length = 0
    vi.unstubAllGlobals()
  })

  async function create() {
    renderer = await createVoxelRenderer({
      canvas: {} as HTMLCanvasElement,
      textures: {
        load: async () => null,
        loadModel: async () => null
      } as unknown as BlockTextureStore,
      library: () => library
    })
    return renderer
  }

  it('sends terrain quads without the replaced fallback and shares model geometry', async () => {
    const render = await create()
    const first = upload('first')
    render.setRegion(first)
    render.setRegion(upload('second'))
    const terrain = terrainOf('first')!
    const instances = region(render, 'first').getObjectByName(
      'voxel-model-instances'
    ) as Three.InstancedMesh
    const secondInstances = region(render, 'second').getObjectByName(
      'voxel-model-instances'
    ) as Three.InstancedMesh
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
    expect(instances.count).toBe(16)
    expect(instances.geometry).toBe(secondInstances.geometry)
    expect(instances.geometry.attributes.position!.count).toBe(24)
    const matrix = new render.three.Matrix4()
    instances.getMatrixAt(0, matrix)
    expect(matrix.elements.slice(12, 15)).toEqual([-32, 48, 64])
    render.scene.updateMatrixWorld(true)
    const worldPoint = new render.three.Vector3()
      .applyMatrix4(matrix)
      .applyMatrix4(instances.matrixWorld)
    expect(worldPoint.toArray()).toEqual([30, 67, -12])
    expect(instances.boundingBox?.min.toArray()).toEqual([-32, 48, 64])
    expect(instances.boundingBox?.max.toArray()).toEqual([224, 56, 80])
  })

  it('adds no scene objects for terrain-only regions and keeps solid empty sections', async () => {
    const render = await create()
    const plain = upload('plain')
    plain.mesh.modelInstances = undefined
    render.setRegion(plain)
    expect(region(render, 'plain')).toBeUndefined()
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
    const content = region(render, 'sparse')
    expect(content.getObjectByName('voxel-model-instances')).toBeUndefined()
    const merged = content.getObjectByName('voxel-models') as Three.Mesh
    expect(merged.geometry.attributes.position!.count).toBe(6 * 24)
    expect(merged.geometry.groups).toHaveLength(1)
    expect(content.children).toHaveLength(1)
  })

  it('disposes region buffers while preserving shared model geometry until refresh', async () => {
    const render = await create()
    render.setRegion(upload('first'))
    render.setRegion(upload('second'))
    const first = region(render, 'first')
    const instances = first.getObjectByName('voxel-model-instances') as Three.InstancedMesh
    const sharedDispose = vi.spyOn(instances.geometry, 'dispose')
    const instanceDispose = vi.spyOn(instances, 'dispose')
    render.removeRegion('first')
    expect(instanceDispose).toHaveBeenCalledOnce()
    expect(terrainCalls.removed).toContain('first')
    expect(terrainOf('first')).toBeUndefined()
    expect(sharedDispose).not.toHaveBeenCalled()
    render.refreshMaterials()
    expect(sharedDispose).toHaveBeenCalledOnce()
    expect(render.regionKeys()).toEqual(['second'])
    const refreshed = region(render, 'second').getObjectByName(
      'voxel-model-instances'
    ) as Three.InstancedMesh
    expect(refreshed.geometry).not.toBe(instances.geometry)
    expect(refreshed.count).toBe(16)
  })

  it('reuses instance GPU allocations for edits and shrinkage', async () => {
    const render = await create()
    const original = upload('edit')
    render.setRegion(original)
    const content = region(render, 'edit')
    const instances = content.getObjectByName('voxel-model-instances') as Three.InstancedMesh
    const instanceMatrix = instances.instanceMatrix
    expect(instanceMatrix.updateRanges).toEqual([])
    instanceMatrix.clearUpdateRanges()
    const edited = upload('edit', 15)
    writeRectQuad(edited.mesh.quads, 0, 4, Int16Array.of(0, -16, 0, 16, 16), Uint8Array.of(0xff), 0)
    edited.mesh.modelInstances!.cells[2 * 3 + 1]!++
    render.setRegion(edited)
    expect(region(render, 'edit')).toBe(content)
    expect(terrainOf('edit')!.bounds[0]).toBe(31)
    expect(instances.instanceMatrix).toBe(instanceMatrix)
    expect(instances.count).toBe(15)
    expect(instanceMatrix.updateRanges).toEqual([{ start: 44, count: 3 }])
  })

  it('replaces only exhausted instance buffers and removes obsolete model batches', async () => {
    const render = await create()
    render.setRegion(upload('grow', 8))
    const content = region(render, 'grow')
    const old = content.getObjectByName('voxel-model-instances') as Three.InstancedMesh
    const dispose = vi.spyOn(old, 'dispose')
    render.setRegion(upload('grow', 17))
    const grown = content.getObjectByName('voxel-model-instances') as Three.InstancedMesh
    expect(grown).not.toBe(old)
    expect(grown.geometry).toBe(old.geometry)
    expect(dispose).toHaveBeenCalledOnce()
    const grownDispose = vi.spyOn(grown, 'dispose')
    render.setRegion(upload('grow', 2))
    expect(grownDispose).toHaveBeenCalledOnce()
    expect(content.getObjectByName('voxel-model-instances')).toBeUndefined()
    expect(content.getObjectByName('voxel-models')).toBeDefined()
  })
})
