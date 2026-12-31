import { beforeAll, describe, expect, it, vi } from 'vitest'
import { compileBedrockGeometry } from '@salplabs/model-viewer/core'
import { iconStream, prepareBlockModelIcon } from './blockModelIcons'
import { renderBlockIcon } from './blockIcons'
import { resolveBlockModel } from './blockModels'
import { loadVanillaModelFixture } from '~/features/shared/vanillaModelFixture'

beforeAll(loadVanillaModelFixture)
import { bakeVoxelModel } from './voxelModelGeometry'
import type { StudioBlock } from './studioTypes'
import type { BlockTextureStore } from './blockTextures'

const block: StudioBlock = { name: 'minecraft:bell', states: { attachment: 'hanging' }, version: 0 }

describe('inventory model rendering', () => {
  it('uses exactly the scene geometry and loads all mapped face sheets', async () => {
    const definition = resolveBlockModel(block, null)!
    const loadModel = vi.fn(async () => null)
    const prepared = await prepareBlockModelIcon(
      { loadModel } as unknown as BlockTextureStore,
      block,
      definition
    )
    const scene = bakeVoxelModel(
      { definition, geometry: compileBedrockGeometry(definition.geometry) },
      block,
      () => 1
    )
    expect(prepared.buffers.positions).toEqual(scene.positions)
    expect(prepared.buffers.normals).toEqual(scene.normals)
    expect(prepared.buffers.uvs).toEqual(scene.uvs)
    expect(prepared.buffers.indices).toEqual(scene.indices)
    expect(loadModel.mock.calls).toEqual(
      prepared.materials.map(material => [material.texture, material.firstFrame])
    )
    expect(prepared.materials.some(material => material.texture.endsWith('/bell_side'))).toBe(true)
  })

  it('selects model icons before legacy flat/cube icons and waits for model resolution', async () => {
    const definition = resolveBlockModel(block, null)!
    const model = vi.fn(async () => definition)
    const load = vi.fn()
    const render = vi.fn(async () => 'data:image/png;base64,model')
    const clear = vi.fn()
    const result = await renderBlockIcon(
      { model, load } as unknown as BlockTextureStore,
      block,
      96,
      { render, clear }
    )
    expect(result).toBe('data:image/png;base64,model')
    expect(model).toHaveBeenCalledWith(block, true)
    expect(render).toHaveBeenCalledWith(block, definition, 96)
    expect(load).not.toHaveBeenCalled()
    expect(clear).not.toHaveBeenCalled()
  })
})

it('fits signed icon vertices, preserves the index stream and reuses the upload storage', async () => {
  const definition = resolveBlockModel(block, null)!
  const store = {
    loadModel: async () => ({ size: 1, pixels: new Uint8Array([128, 255, 16, 255]), tint: 'none' })
  } as unknown as BlockTextureStore
  const prepared = await prepareBlockModelIcon(store, block, definition)
  const pack = iconStream()
  const stream = pack(prepared)
  expect(stream.indices).toBe(prepared.buffers.indices)
  expect(stream.count).toBe(prepared.buffers.positions.length / 3)
  for (let i = 0; i < stream.count; i++) {
    expect(Math.abs(stream.vertices[6 * i]!)).toBeLessThan(1)
    expect(Math.abs(stream.vertices[6 * i + 1]!)).toBeLessThan(1)
    expect(stream.vertices[6 * i + 2]!).toBeGreaterThan(0)
    expect(stream.vertices[6 * i + 2]!).toBeLessThan(1)
  }
  const vertices = stream.vertices,
    pixels = stream.pixels
  expect([
    ...pixels.slice(stream.size * stream.size * 4, stream.size * stream.size * 4 + 4)
  ]).toEqual([128, 255, 16, 255])
  const second = pack(prepared)
  expect(second.vertices).toBe(vertices)
  expect(second.pixels).toBe(pixels)
})
