import {
  extractTextureSetFrame,
  supportsHeightmapPreview,
  validateTextureSetFlipbookLayers
} from '@salpland/editor-texture'
import type {
  TextureSetInput,
  TextureUniform
} from '../../../app/features/texture/model/textureSetRenderer'
import type { TextureMaterialSnapshot } from './contracts'

const maps = [
  'color',
  'color_unlit',
  'normal',
  'heightmap',
  'metalness',
  'emissive',
  'roughness',
  'metalness_emissive_roughness',
  'metalness_emissive_roughness_subsurface'
] as const
export function textureMaterialPreview(state: TextureMaterialSnapshot, step = 0) {
  const source = state.document?.layers ?? {}
  const image = (name: string) => state.images[name] ?? null
  const usable = (name: string) =>
    !!source[name] &&
    (source[name]!.kind === 'uniform' ? source[name]!.value != null : !!image(name))
  const color = usable('color') ? 'color' : usable('color_unlit') ? 'color_unlit' : null
  const packed = usable('metalness_emissive_roughness_subsurface')
    ? 'metalness_emissive_roughness_subsurface'
    : usable('metalness_emissive_roughness')
      ? 'metalness_emissive_roughness'
      : null
  const resolved = state.animation?.resolved
  const frames = Object.fromEntries(
    maps
      .filter(name => name === color || (name !== 'color' && name !== 'color_unlit'))
      .filter(usable)
      .map(name => [name === color ? 'color' : name, image(name)])
  )
  const validation = resolved
    ? validateTextureSetFlipbookLayers(resolved, frames)
    : { valid: false, message: null }
  const sequence = resolved?.layout.playbackSequence ?? []
  const slot = sequence[step % Math.max(1, sequence.length)] ?? 0
  const frame = (name: string) => {
    const pixels = image(name)
    return pixels && resolved && validation.valid
      ? extractTextureSetFrame(pixels, slot, resolved.layout)
      : pixels
  }
  const input: TextureSetInput = {}
  if (!state.document && state.activeLayer && image(state.activeLayer))
    input.color = { imageData: image(state.activeLayer), uniform: null }
  if (color)
    input[color] = {
      imageData: frame(color),
      uniform: source[color]?.kind === 'uniform' ? (source[color]!.value as TextureUniform) : null
    }
  for (const name of ['normal', 'heightmap', 'metalness', 'emissive', 'roughness'] as const)
    if (source[name])
      input[name] = {
        imageData: frame(name),
        uniform: source[name]!.kind === 'uniform' ? (source[name]!.value as TextureUniform) : null
      }
  if (packed)
    input[packed.endsWith('_subsurface') ? 'mers' : 'mer'] = {
      imageData: frame(packed),
      uniform: source[packed]!.kind === 'uniform' ? (source[packed]!.value as TextureUniform) : null
    }
  const heightmap = supportsHeightmapPreview(state.animation?.sourcePath ?? state.sourcePath)
  return {
    input,
    animated: !!resolved && validation.valid,
    sequence,
    ticks: resolved?.entry.ticks_per_frame ?? 10,
    heightmap,
    animationError: resolved && !validation.valid ? validation.message : null,
    heightmapError:
      !heightmap && source.heightmap
        ? 'Heightmap relief is disabled for this texture-object preview; Minecraft uses a normal map for this target.'
        : null
  }
}
