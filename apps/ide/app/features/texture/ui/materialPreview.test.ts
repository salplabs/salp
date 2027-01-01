import { expect, it } from 'vitest'
import { buildResolvedFlipbook } from '@salplabs/editor-texture'
import { textureMaterialPreview } from './materialPreview'
import type { TextureMaterialSnapshot } from './contracts'

function image(width = 1, height = 1): ImageData {
  return { width, height, data: new Uint8ClampedArray(width * height * 4).fill(100) } as ImageData
}
function material(): TextureMaterialSnapshot {
  return {
    sourcePath: 'RP/textures/blocks/test.png',
    document: {
      formatVersion: '1.21.30',
      layers: {
        color: { kind: 'reference', value: 'albedo' },
        normal: { kind: 'reference', value: 'normal' },
        roughness: { kind: 'uniform', value: 0.5 },
        metalness_emissive_roughness_subsurface: { kind: 'reference', value: 'packed' }
      },
      diagnostics: []
    },
    images: { color: image(), normal: image(), metalness_emissive_roughness_subsurface: image() },
    activeLayer: 'color',
    layers: ['color', 'normal'],
    animation: null,
    revision: 1,
    sourceRevision: 1,
    sourceError: null
  }
}
it('keeps uniforms, packed channels and normal maps in material input', () => {
  const state = material()
  const result = textureMaterialPreview(state)
  expect(result.input.normal?.imageData).toBe(state.images.normal)
  expect(result.input.roughness?.uniform).toBe(0.5)
  expect(result.input.mers?.imageData).toBe(state.images.metalness_emissive_roughness_subsurface)
  expect(result.input.color?.imageData).toBe(state.images.color)
})
it('borrows strips at the same animation slot for every map and reports incompatible linked map dimensions', () => {
  const state = material()
  const pixels = image(2, 4)
  const resolved = buildResolvedFlipbook(
    { flipbook_texture: 'textures/blocks/test', frames: [1, 0], ticks_per_frame: 4 },
    2,
    4
  )
  state.animation = {
    sourcePath: 'RP/textures/blocks/test.png',
    resolved,
    activeSlot: 0,
    viewMode: 'single',
    previewPlaying: false
  }
  state.images = { color: pixels, normal: pixels, metalness_emissive_roughness_subsurface: pixels }
  const result = textureMaterialPreview(state)
  expect(result.animated).toBe(true)
  expect(result.input.frame).toBe(1)
  expect(result.input.color?.imageData).toBe(pixels)
  expect(result.input.normal?.imageData).toBe(pixels)
  expect(result.input.mers?.imageData).toBe(pixels)
  state.images = { ...state.images, normal: image(3, 4) }
  const invalid = textureMaterialPreview(state)
  expect(invalid.animated).toBe(false)
  expect(invalid.animationError).toBeTruthy()
  expect(invalid.input.normal?.imageData?.height).toBe(4)
})
it('keeps a raw image useful while sidecar JSON is invalid and preserves color-unlit precedence', () => {
  const state = material()
  state.document = null
  expect(textureMaterialPreview(state).input.color?.imageData).toBe(state.images.color)
  state.document = {
    formatVersion: '1.21.30',
    layers: {
      color_unlit: { kind: 'uniform', value: '#ffffff' },
      heightmap: { kind: 'reference', value: 'height' }
    },
    diagnostics: []
  }
  state.images = { heightmap: image() }
  state.activeLayer = 'heightmap'
  state.animation = {
    sourcePath: 'RP/textures/items/test.png',
    resolved: null,
    activeSlot: 0,
    viewMode: 'single',
    previewPlaying: false
  }
  const result = textureMaterialPreview(state)
  expect(result.input.color_unlit?.uniform).toBe('#ffffff')
  expect(result.input.color).toBeUndefined()
  expect(result.heightmapError).toBeTruthy()
})
