import { Color, DoubleSide, FrontSide, type IUniform, Material, Texture, Vector4 } from 'three'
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

/** Seconds every glint sweeps by; one clock so enchanted parts move together. */
const ENTITY_TIME = { value: 0 }

/** Advance the clock glint and other animated material effects read. */
export function advanceEntityMaterialTime(deltaSeconds: number) {
  ENTITY_TIME.value = (ENTITY_TIME.value + deltaSeconds) % 3600
}

export type EntityTextureMaterial = Material & {
  uniforms: Record<string, IUniform>
  map: Texture | null
  userData: { entityBlendMode: EntityTextureBlendMode; entityEmissive?: boolean }
}

export function createEntityTextureMaterial(
  texture: Texture,
  mode: EntityTextureBlendMode = 'cutout',
  options: EntityTextureMaterialOptions = {}
): EntityTextureMaterial {
  const blend = mode === 'blend'
  const material = new Material() as EntityTextureMaterial
  material.uniforms = {
    map: { value: texture },
    layer1: { value: texture },
    layer2: { value: texture },
    layer3: { value: texture },
    LAYERCOUNT: { value: 0 },
    SHADE: { value: options.unshaded !== true },
    LIGHTCOLOR: { value: new Color(1, 1, 1) },
    TINTCOLOR: { value: new Color(1, 1, 1) },
    TINTNORMAL: { value: false },
    TINTCOLORABLE: { value: false },
    ENTITYCOLOR: { value: new Vector4(1, 1, 1, 1) },
    ENTITYOVERLAY: { value: new Vector4(0, 0, 0, 0) },
    EMISSIVE: { value: options.emissive === true },
    ALPHABLEND: { value: blend },
    COLORMASK: { value: options.colorMask === true },
    GLINT: { value: options.glint === true },
    UVANIM: { value: new Vector4(0, 0, 1, 1) },
    UVANIMATED: { value: false },
    TIME: ENTITY_TIME
  }
  material.side = options.doubleSided === false ? FrontSide : DoubleSide
  material.transparent = blend
  material.depthWrite = !blend
  material.map = texture
  material.userData.entityBlendMode = mode
  material.userData.entityEmissive = options.emissive === true
  material.userData.unshaded = options.unshaded === true
  return material
}

/** Scroll and scale the texture as `uv_anim` does (`[offsetU, offsetV, scaleU, scaleV]`); null resets. */
export function setEntityTextureUvAnim(
  material: EntityTextureMaterial,
  anim: readonly [number, number, number, number] | null
) {
  ;(material.uniforms.UVANIM!.value as Vector4).set(...(anim ?? [0, 0, 1, 1]))
  material.uniforms.UVANIMATED!.value = anim !== null
}

/** Draw `material` with an entity material's traits (none resets them). */
export function setEntityTextureTraits(
  material: EntityTextureMaterial,
  options: EntityTextureMaterialOptions = {}
) {
  material.uniforms.EMISSIVE!.value = options.emissive === true
  material.uniforms.COLORMASK!.value = options.colorMask === true
  material.uniforms.GLINT!.value = options.glint === true
  material.userData.entityEmissive = options.emissive === true
  const side = options.doubleSided === false ? FrontSide : DoubleSide
  if (material.side !== side) {
    material.side = side
    material.needsUpdate = true
  }
}

export function setEntityTextureTint(
  material: EntityTextureMaterial,
  color: readonly [number, number, number] | null,
  layers: EntityTextureTintLayers = { normal: true, colorable: true }
) {
  ;(material.uniforms.TINTCOLOR!.value as Color).setRGB(
    color?.[0] ?? 1,
    color?.[1] ?? 1,
    color?.[2] ?? 1
  )
  material.uniforms.TINTNORMAL!.value = Boolean(color) && layers.normal
  material.uniforms.TINTCOLORABLE!.value = Boolean(color) && layers.colorable
}

export function setEntityTextureMap(material: EntityTextureMaterial, texture: Texture) {
  material.map = texture
  material.uniforms.map!.value = texture
  material.needsUpdate = true
}

/**
 * A render controller's tints: `color` multiplies the drawn colour, `overlay`
 * mixes over it by its alpha. Null resets each.
 */
export function setEntityTextureTints(
  material: EntityTextureMaterial,
  color: readonly [number, number, number, number] | null,
  overlay: readonly [number, number, number, number] | null
) {
  ;(material.uniforms.ENTITYCOLOR!.value as Vector4).set(...(color ?? [1, 1, 1, 1]))
  ;(material.uniforms.ENTITYOVERLAY!.value as Vector4).set(...(overlay ?? [0, 0, 0, 0]))
}

/** Light the material as a render controller asks; null lights it as usual. */
export function setEntityTextureLighting(
  material: EntityTextureMaterial,
  lighting: { ignore: boolean; multiplier: number } | null
) {
  material.uniforms.SHADE!.value = !lighting?.ignore && !material.userData.unshaded
  ;(material.uniforms.LIGHTCOLOR!.value as Color).setScalar(
    lighting && !lighting.ignore ? lighting.multiplier : 1
  )
}

/** Most layers drawn over the base texture. */
const MAX_TEXTURE_LAYERS = 3

/**
 * Draw `layers` over the base texture, bottom first, each mixed in by its own
 * alpha (a villager's biome, profession and level overlays). Extra layers
 * beyond {@link MAX_TEXTURE_LAYERS} are left out.
 */
export function setEntityTextureLayers(
  material: EntityTextureMaterial,
  layers: readonly Texture[]
) {
  const base = material.uniforms.map!.value as Texture
  material.uniforms.layer1!.value = layers[0] ?? base
  material.uniforms.layer2!.value = layers[1] ?? base
  material.uniforms.layer3!.value = layers[2] ?? base
  material.uniforms.LAYERCOUNT!.value = Math.min(layers.length, MAX_TEXTURE_LAYERS)
}
