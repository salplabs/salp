import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  requestWorldBlocks as requestReleaseWorldBlocks,
  vanillaQueries
} from '@salplabs/ide-runtime/browser'
import { loadVanillaCatalog } from '~/vanillaPacks/vanillaSource'
import {
  blockFaceTexture,
  faceTextureFor,
  loadWorldBlockLibrary,
  type WorldBlocks
} from './worldBlocks'

describe('terrain face textures', () => {
  const definition = {
    identifier: 'minecraft:furnace',
    texture: 'side',
    faceTextures: {
      north: 'north',
      east: 'east',
      south: 'front',
      west: 'west',
      up: 'top',
      down: 'bottom'
    },
    source: 'vanilla' as const,
    supported: true
  }
  const jigsaw = {
    identifier: 'minecraft:jigsaw',
    texture: 'jigsaw_side',
    faceTextures: {
      north: 'jigsaw_front',
      south: 'jigsaw_back',
      east: 'jigsaw_side',
      west: 'jigsaw_side',
      up: 'jigsaw_lock',
      down: 'jigsaw_side'
    },
    source: 'vanilla' as const,
    supported: true
  }

  it('rotates cardinal faces from the canonical south-facing definition', () => {
    const northFacing = { states: { facing_direction: 2 } }
    expect(faceTextureFor(definition, 'north', northFacing)?.alias).toBe('front')
    expect(faceTextureFor(definition, 'east', northFacing)?.alias).toBe('west')

    const eastFacing = { states: { 'minecraft:cardinal_direction': 'east' } }
    expect(faceTextureFor(definition, 'east', eastFacing)?.alias).toBe('front')
    expect(faceTextureFor(definition, 'south', eastFacing)?.alias).toBe('west')
    expect(faceTextureFor(definition, 'up', eastFacing)?.alias).toBe('top')
  })

  it('orients north-front blocks like jigsaws in every direction', () => {
    const east = { states: { facing_direction: 5 } }
    expect(faceTextureFor(jigsaw, 'east', east)?.alias).toBe('jigsaw_front')
    expect(faceTextureFor(jigsaw, 'west', east)?.alias).toBe('jigsaw_back')
    expect(faceTextureFor(jigsaw, 'up', east)?.alias).toBe('jigsaw_lock')
    const north = { states: { facing_direction: 2 } }
    expect(faceTextureFor(jigsaw, 'north', north)?.alias).toBe('jigsaw_front')
    const up = { states: { facing_direction: 1 } }
    expect(faceTextureFor(jigsaw, 'up', up)?.alias).toBe('jigsaw_front')
    expect(faceTextureFor(jigsaw, 'down', up)?.alias).toBe('jigsaw_back')
    expect(faceTextureFor(jigsaw, 'south', up)?.alias).toBe('jigsaw_lock')
    const down = { states: { facing_direction: 0 } }
    expect(faceTextureFor(jigsaw, 'down', down)?.alias).toBe('jigsaw_front')
    expect(faceTextureFor(jigsaw, 'up', down)?.alias).toBe('jigsaw_back')
    // South-front blocks keep their behavior and gain vertical facing.
    expect(faceTextureFor(definition, 'up', up)?.alias).toBe('front')
  })

  it('turns face textures so jigsaw arrows point out of the front', () => {
    const face = (states: Record<string, unknown>, direction: string) =>
      faceTextureFor(jigsaw, direction, { states })
    // Facing north: side arrows turn to point north, out of the front.
    expect(face({ facing_direction: 2 }, 'north')).toEqual({ alias: 'jigsaw_front', turn: 0 })
    expect(face({ facing_direction: 2 }, 'up')).toEqual({ alias: 'jigsaw_lock', turn: 0 })
    expect(face({ facing_direction: 2 }, 'east')).toEqual({ alias: 'jigsaw_side', turn: 1 })
    expect(face({ facing_direction: 2 }, 'west')).toEqual({ alias: 'jigsaw_side', turn: 3 })
    expect(face({ facing_direction: 2 }, 'down')).toEqual({ alias: 'jigsaw_side', turn: 2 })
    // Facing east: the lock notch and the side arrows point east.
    expect(face({ facing_direction: 5 }, 'up')).toEqual({ alias: 'jigsaw_lock', turn: 1 })
    expect(face({ facing_direction: 5 }, 'north')).toEqual({ alias: 'jigsaw_side', turn: 3 })
    expect(face({ facing_direction: 5 }, 'south')).toEqual({ alias: 'jigsaw_side', turn: 1 })
    // Facing up, rotation 0 (south): the front's top points south, the lock
    // notch and the side arrows point up.
    expect(face({ facing_direction: 1, rotation: 0 }, 'up')).toEqual({
      alias: 'jigsaw_front',
      turn: 2
    })
    expect(face({ facing_direction: 1, rotation: 0 }, 'south')).toEqual({
      alias: 'jigsaw_lock',
      turn: 0
    })
    expect(face({ facing_direction: 1, rotation: 0 }, 'east')).toEqual({
      alias: 'jigsaw_side',
      turn: 0
    })
    expect(face({ facing_direction: 1, rotation: 0 }, 'north')).toEqual({
      alias: 'jigsaw_side',
      turn: 0
    })
    // Rotation moves the lock around the vertical axis.
    expect(face({ facing_direction: 1, rotation: 1 }, 'west')?.alias).toBe('jigsaw_lock')
    expect(face({ facing_direction: 1, rotation: 2 }, 'north')?.alias).toBe('jigsaw_lock')
    expect(face({ facing_direction: 1, rotation: 2 }, 'up')).toEqual({
      alias: 'jigsaw_front',
      turn: 0
    })
    expect(face({ facing_direction: 0, rotation: 3 }, 'east')?.alias).toBe('jigsaw_lock')
    expect(face({ facing_direction: 0, rotation: 3 }, 'down')?.alias).toBe('jigsaw_front')
  })

  it('moves pillar end textures onto the selected axis', () => {
    expect(blockFaceTexture({ states: { pillar_axis: 'x' } }, 'east').direction).toBe('up')
    expect(blockFaceTexture({ states: { pillar_axis: 'x' } }, 'up').direction).toBe('west')
    expect(blockFaceTexture({ states: { 'minecraft:pillar_axis': 'z' } }, 'south').direction).toBe(
      'up'
    )
    expect(blockFaceTexture({ states: { 'minecraft:pillar_axis': 'z' } }, 'up').direction).toBe(
      'north'
    )
  })
})

const release: WorldBlocks = {
  library: { blocks: {}, textures: { stone: 'textures/blocks/stone' }, diagnostics: [] },
  files: { blocks: {}, terrain: {}, geometries: {} }
}

vi.mock('@salplabs/ide-runtime/browser', () => ({
  vanillaQueries: { ready: Promise.resolve(), query: vi.fn() },
  requestWorldBlocks: vi.fn()
}))

const vanillaVersion = { edition: 'stable' as const, version: '1.21.0', revision: 'abc' }

vi.mock('~/vanillaPacks/vanillaSource', () => ({
  loadVanillaCatalog: vi.fn()
}))

// Previews read the installed release the Vanilla Packs settings select.
vi.mock('~/vanillaPacks', async () => {
  const source = await import('~/vanillaPacks/vanillaSource')
  return {
    vanillaPacks: {
      installedRelease: async () => {
        try {
          return (await source.loadVanillaCatalog()).version
        } catch {
          return null
        }
      }
    }
  }
})

beforeEach(() => {
  vi.mocked(loadVanillaCatalog).mockReset()
  vi.mocked(loadVanillaCatalog).mockResolvedValue({ version: vanillaVersion, files: [] } as never)
  vi.mocked(requestReleaseWorldBlocks).mockReset()
  vi.mocked(requestReleaseWorldBlocks).mockResolvedValue(release)
})

describe('loadWorldBlockLibrary', () => {
  it('takes the layered index library as given', async () => {
    const layered: WorldBlocks = {
      library: { blocks: {}, textures: {}, diagnostics: [] },
      files: { blocks: { 'demo:lamp': ['RP/blocks.json'] }, terrain: {}, geometries: {} }
    }
    const requestWorldBlocks = vi.fn(async () => layered)
    expect(await loadWorldBlockLibrary({ requestWorldBlocks, vanillaVersion })).toBe(layered)
    expect(requestWorldBlocks).toHaveBeenCalledOnce()
    expect(requestReleaseWorldBlocks).not.toHaveBeenCalled()
  })

  it('falls back to the bound or selected release alone without a project index', async () => {
    const bound = { ...vanillaVersion, revision: 'bound-structure' }
    expect(await loadWorldBlockLibrary({ vanillaVersion: bound })).toBe(release)
    expect(requestReleaseWorldBlocks).toHaveBeenLastCalledWith(vanillaQueries, bound)
    expect(loadVanillaCatalog).not.toHaveBeenCalled()
    expect(await loadWorldBlockLibrary(null)).toBe(release)
    expect(requestReleaseWorldBlocks).toHaveBeenLastCalledWith(vanillaQueries, vanillaVersion)
  })

  it('is empty while no release is installed or the release cannot answer', async () => {
    vi.mocked(loadVanillaCatalog).mockRejectedValue(new Error('offline'))
    expect((await loadWorldBlockLibrary(null)).library.blocks).toEqual({})
    expect(requestReleaseWorldBlocks).not.toHaveBeenCalled()
    vi.mocked(requestReleaseWorldBlocks).mockRejectedValueOnce(new Error('missing'))
    expect((await loadWorldBlockLibrary({ vanillaVersion })).library.blocks).toEqual({})
  })
})
