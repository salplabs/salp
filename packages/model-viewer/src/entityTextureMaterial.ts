import { type MaterialCatalog, NAMED_MATERIALS } from './materials'
import type { ModelTexture as Texture } from './scene/imageCache'
import { DoubleSide, FrontSide, Material } from '@salplabs/scene'
export type EntityTextureBlendMode = 'cutout' | 'blend'

export type EntityTextureTintLayers = {
  normal: boolean
  colorable: boolean
}

export type EntityTextureMaterialOptions = {
  emissive?: boolean
  /** Back faces draw too (most entity materials disable culling). Default true. */
  doubleSided?: boolean
  /** Texture alpha masks where the render controller `color` dyes. */
  colorMask?: boolean
  /** The enchantment glint sweeps over the texture. */
  glint?: boolean
  /** Every side draws at the same brightness (a block's `face_dimming: false`). */
  unshaded?: boolean
}

/**
 * How a material draws in the preview, from its traits in `catalog`: blend and
 * additive materials blend, the rest alpha-test, opaque ones included, so empty
 * texels stay empty; emissive ones glow, glinting
 * ones sweep the enchantment glint, colour-masked ones dye by texture alpha.
 */
export function materialDrawing(
  materialName: string,
  catalog: MaterialCatalog = NAMED_MATERIALS
): EntityTextureMaterialOptions & { mode: EntityTextureBlendMode } {
  const traits = catalog.traits(materialName)
  return {
    mode: traits.blend === 'blend' || traits.blend === 'additive' ? 'blend' : 'cutout',
    emissive: traits.emissive,
    doubleSided: traits.doubleSided,
    colorMask: traits.colorMask,
    glint: traits.glint
  }
}

/** Seconds every glint sweeps by; one clock so enchanted parts move together. */
export let entityTime = 0
export function advanceEntityMaterialTime(deltaSeconds: number) {
  entityTime = (entityTime + deltaSeconds) % 3600
}

// Exact shader layout at words 32..53. Time, paint coverage and the water
// plane belong to the view and are filled in when the draw is submitted.
export const enum Trait {
  Shade = 1,
  UvAnimated = 2,
  ColorMask = 4,
  Emissive = 8,
  TintColorable = 16,
  TintNormal = 32,
  Glint = 64,
  AlphaBlend = 128
}
const defaults = new Float32Array([
  0, 0, 1, 1, 1, 1, 1, 0, 1, 1, 1, 0, 1, 1, 1, 1, 0, 0, 0, 0, 0, 0
])
export class EntityTextureMaterial extends Material {
  readonly params = defaults.slice()
  readonly textures: Texture[]
  get map() {
    return this.textures[0]!
  }
  get moving() {
    return !!(this.params[20]! & (Trait.UvAnimated | Trait.Glint))
  }
  constructor(
    texture: Texture,
    mode: EntityTextureBlendMode,
    options: EntityTextureMaterialOptions
  ) {
    super()
    this.textures = [texture]
    this.transparent = mode === 'blend'
    this.depthWrite = !this.transparent
    this.userData.entityBlendMode = mode
    this.userData.unshaded = options.unshaded === true
    this.params[20] =
      (options.unshaded ? 0 : Trait.Shade) | (this.transparent ? Trait.AlphaBlend : 0)
    setEntityTextureTraits(this, options)
  }
}
export function createEntityTextureMaterial(
  texture: Texture,
  mode: EntityTextureBlendMode = 'cutout',
  options: EntityTextureMaterialOptions = {}
) {
  return new EntityTextureMaterial(texture, mode, options)
}
type Quad = readonly [number, number, number, number]
function write4(p: Float32Array, i: number, v: Quad | null) {
  if (v) p.set(v, i)
  else for (let j = i; j < i + 4; j++) p[j] = defaults[j]!
}
export function setEntityTextureUvAnim(material: EntityTextureMaterial, anim: Quad | null) {
  const p = material.params
  write4(p, 0, anim)
  p[20] = anim ? p[20]! | Trait.UvAnimated : p[20]! & ~Trait.UvAnimated
}
export function setEntityTextureTraits(
  material: EntityTextureMaterial,
  options: EntityTextureMaterialOptions = {}
) {
  const p = material.params
  p[20] =
    (p[20]! & ~(Trait.Emissive | Trait.ColorMask | Trait.Glint)) |
    (options.emissive ? Trait.Emissive : 0) |
    (options.colorMask ? Trait.ColorMask : 0) |
    (options.glint ? Trait.Glint : 0)
  material.userData.entityEmissive = options.emissive === true
  material.side = options.doubleSided === false ? FrontSide : DoubleSide
}
export function setEntityTextureTint(
  material: EntityTextureMaterial,
  color: readonly [number, number, number] | null,
  layers?: EntityTextureTintLayers
) {
  const p = material.params
  p[8] = color?.[0] ?? 1
  p[9] = color?.[1] ?? 1
  p[10] = color?.[2] ?? 1
  p[20] =
    (p[20]! & ~(Trait.TintNormal | Trait.TintColorable)) |
    (color && layers?.normal !== false ? Trait.TintNormal : 0) |
    (color && layers?.colorable !== false ? Trait.TintColorable : 0)
}
export function setEntityTextureMap(material: EntityTextureMaterial, texture: Texture) {
  material.textures[0] = texture
}
export function setEntityTextureTints(
  material: EntityTextureMaterial,
  color: Quad | null,
  overlay: Quad | null
) {
  write4(material.params, 12, color)
  write4(material.params, 16, overlay)
}
export function setEntityTextureLighting(
  material: EntityTextureMaterial,
  lighting: { ignore: boolean; multiplier: number } | null
) {
  const p = material.params
  p[20] =
    lighting?.ignore || material.userData.unshaded ? p[20]! & ~Trait.Shade : p[20]! | Trait.Shade
  p[4] = p[5] = p[6] = lighting && !lighting.ignore ? lighting.multiplier : 1
}
export function setEntityTextureLayers(
  material: EntityTextureMaterial,
  layers: readonly Texture[]
) {
  const n = Math.min(3, layers.length)
  material.params[21] = n
  material.textures.length = n + 1
  for (let i = 0; i < n; i++) material.textures[i + 1] = layers[i]!
}
