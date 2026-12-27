import { describe, expect, it } from 'vitest'
import * as three from 'three'
import { BLOCK_TEXTURE_TILE } from './blockTextures'
import { createVoxelAtlas } from './voxelAtlas'

const TILE_BYTES = BLOCK_TEXTURE_TILE * BLOCK_TEXTURE_TILE * 4

function texels(red: number) {
  const pixels = new Uint8Array(TILE_BYTES)
  for (let at = 0; at < pixels.length; at += 4) pixels.set([red, 0, 0, 255], at)
  return { pixels, size: BLOCK_TEXTURE_TILE }
}

describe('voxel atlas', () => {
  it('starts small and doubles its layers as tiles arrive, keeping every tile', () => {
    const atlas = createVoxelAtlas(three, 200)
    const first = atlas.textures.atlas
    expect(first.image.depth).toBe(64)
    for (let index = 0; index < 70; index++)
      atlas.resolveMaterial(atlas.material(`m${index}`), `tile${index}`, texels(index), 'none')
    const grown = atlas.textures.atlas
    expect(grown).not.toBe(first)
    expect(grown.image.depth).toBe(128)
    // Model materials sample the grown array too.
    expect(atlas.materials[0].uniforms.atlas!.value).toBe(grown)
    const data = grown.image.data as Uint8Array
    expect(data[0]).toBe(0)
    expect(data[63 * TILE_BYTES]).toBe(63)
    expect(data[69 * TILE_BYTES]).toBe(69)
    atlas.dispose()
  })

  it('stops at the GPU layer limit', () => {
    const atlas = createVoxelAtlas(three, 3)
    for (let index = 0; index < 4; index++)
      atlas.resolveMaterial(atlas.material(`m${index}`), `tile${index}`, texels(index), 'none')
    expect(atlas.textures.atlas.image.depth).toBe(3)
    atlas.dispose()
  })

  it('resamples tiles of another size to the layer size', () => {
    const atlas = createVoxelAtlas(three, 4)
    const small = Uint8Array.from([10, 0, 0, 255, 20, 0, 0, 255, 30, 0, 0, 255, 40, 0, 0, 255])
    atlas.resolveMaterial(atlas.material('m'), 'small', { pixels: small, size: 2 }, 'none')
    const data = atlas.textures.atlas.image.data as Uint8Array
    expect(data[0]).toBe(10)
    expect(data[(BLOCK_TEXTURE_TILE - 1) * 4]).toBe(20)
    expect(data[TILE_BYTES - 4]).toBe(40)
    atlas.dispose()
  })
})
