import { describe, expect, it } from 'vitest'
import * as three from '@salplabs/scene'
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
    const first = atlas.data.pixels
    const initial = atlas.heldBytes()
    expect(atlas.data.layers).toBe(64)
    for (let index = 0; index < 70; index++)
      atlas.resolveMaterial(atlas.material(`m${index}`), `tile${index}`, texels(index), 'none')
    const grown = atlas.data.pixels
    expect(grown).not.toBe(first)
    expect(atlas.data.layers).toBe(128)
    const mipPixels = 64 ** 2 + 32 ** 2 + 16 ** 2 + 8 ** 2 + 4 ** 2 + 2 ** 2 + 1
    expect(atlas.heldBytes() - initial).toBe(first.byteLength + 64 * mipPixels * 4)
    const data = grown
    expect(data[0]).toBe(0)
    expect(data[63 * TILE_BYTES]).toBe(63)
    expect(data[69 * TILE_BYTES]).toBe(69)
    atlas.clear()
    expect(atlas.heldBytes()).toBe(initial)
    expect(atlas.data.layers).toBe(64)
    atlas.dispose()
  })

  it('deduplicates in-flight materials and publishes packed IDs only after upload', () => {
    const atlas = createVoxelAtlas(three, 4)
    const a = atlas.material('a')
    expect(atlas.beginLoad(0)).toBe(false)
    expect(atlas.beginLoad(a)).toBe(true)
    expect(atlas.beginLoad(a)).toBe(false)
    atlas.retryLoad(a)
    expect(atlas.beginLoad(a)).toBe(true)
    atlas.resolveMaterial(a, 'a', texels(1), 'none')
    atlas.flush(1)
    const b = atlas.material('b')
    atlas.resolveMaterial(b, 'b', texels(2), 'none')
    expect(atlas.flush(2)).toBe(true)
    const bytes = atlas.data.table
    expect(bytes[b * 4]).toBe(0)
    atlas.flush(300)
    expect(bytes[a * 4]).toBe(1)
    expect(bytes[b * 4]).toBe(2)
    expect(atlas.beginLoad(b)).toBe(false)
    atlas.clear()
    expect(atlas.beginLoad(atlas.material('b'))).toBe(true)
    atlas.dispose()
  })

  it('stops at the GPU layer limit', () => {
    const atlas = createVoxelAtlas(three, 3)
    for (let index = 0; index < 4; index++)
      atlas.resolveMaterial(atlas.material(`m${index}`), `tile${index}`, texels(index), 'none')
    expect(atlas.data.layers).toBe(3)
    atlas.dispose()
  })

  it('resamples tiles of another size to the layer size', () => {
    const atlas = createVoxelAtlas(three, 4)
    const small = Uint8Array.from([10, 0, 0, 255, 20, 0, 0, 255, 30, 0, 0, 255, 40, 0, 0, 255])
    atlas.resolveMaterial(atlas.material('m'), 'small', { pixels: small, size: 2 }, 'none')
    const data = atlas.data.pixels
    expect(data[0]).toBe(10)
    expect(data[(BLOCK_TEXTURE_TILE - 1) * 4]).toBe(20)
    expect(data[TILE_BYTES - 4]).toBe(40)
    atlas.dispose()
  })
})
