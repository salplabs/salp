/**
 * Entity material traits: how a material named by a client entity draws,
 * read from what it resolves to. The project's language session resolves the
 * pack's `.material` files over vanilla's materials (inheritance, merging,
 * list operations); this only maps the result to what the preview can draw.
 */

export type MaterialBlend = 'opaque' | 'cutout' | 'blend' | 'additive'

export type MaterialTraits = {
  blend: MaterialBlend
  /** Both sides of a face draw (culling disabled). */
  doubleSided: boolean
  /** Texture alpha is a glow mask: masked texels ignore lighting. */
  emissive: boolean
  /** The `color` tint applies only where texture alpha marks it (dyed collars, leather). */
  colorMask: boolean
  /** Texture layers draw over the base by their alpha. */
  layered: boolean
  glint: boolean
  /** `uv_anim` scrolls the texture (a charged creeper's swirl). */
  uvAnim: boolean
}

/** How a material looks once everything it inherits is applied (`ResolvedMaterial` of the protocol). */
export type MaterialFacts = {
  name: string
  /** The parent nothing defines, where the inheritance ends early. */
  unknownParent: string | null
  looks: readonly string[]
}

/** Traits a name alone suggests, for materials whose definition is not known. */
function traitsByName(name: string): MaterialTraits {
  const alphaTest = /alpha[_-]?test|alphatest|cutout/.test(name)
  return {
    blend: /additive|_add$/.test(name)
      ? 'additive'
      : !alphaTest && /blend|translucent|transparent/.test(name)
        ? 'blend'
        : name === 'opaque'
          ? 'opaque'
          : 'cutout',
    emissive: /emissive/.test(name),
    glint: /glint|enchanted/.test(name),
    colorMask: /change_color|color_mask|multicolor|leather/.test(name),
    layered: /multitexture|masked/.test(name),
    doubleSided: name !== 'entity' && !/one_sided/.test(name),
    uvAnim: false
  }
}

function traitsOf(material: MaterialFacts): MaterialTraits {
  const has = (look: string) => material.looks.includes(look)
  const traits: MaterialTraits = {
    blend: has('blended')
      ? has('additive')
        ? 'additive'
        : 'blend'
      : has('cutout')
        ? 'cutout'
        : 'opaque',
    doubleSided: has('doubleSided'),
    emissive: has('glows'),
    colorMask: has('colorMask'),
    layered: has('layered'),
    glint: has('glint'),
    uvAnim: has('scrolls')
  }
  if (!material.unknownParent) return traits
  // What it inherits is a guess, so what it adds shows on top of that.
  const parent = traitsByName(material.unknownParent.toLowerCase())
  return {
    blend: traits.blend === 'opaque' ? parent.blend : traits.blend,
    doubleSided: traits.doubleSided || parent.doubleSided,
    emissive: traits.emissive || parent.emissive,
    colorMask: traits.colorMask || parent.colorMask,
    layered: traits.layered || parent.layered,
    glint: traits.glint || parent.glint,
    uvAnim: traits.uvAnim || parent.uvAnim
  }
}

/** Material traits by name; a material it does not have is guessed from its name. */
export class MaterialCatalog {
  private readonly materials: ReadonlyMap<string, MaterialFacts>
  private readonly cache = new Map<string, MaterialTraits>()

  constructor(materials: readonly MaterialFacts[] = []) {
    this.materials = new Map(
      materials.map(material => [material.name.toLowerCase(), material] as const)
    )
  }

  traits(name: string): MaterialTraits {
    const cached = this.cache.get(name)
    if (cached) return cached
    const key = name.trim().toLowerCase()
    const material = this.materials.get(key)
    const traits = material ? traitsOf(material) : traitsByName(key)
    this.cache.set(name, traits)
    return traits
  }
}

/** The catalog without a project: traits guessed from names alone. */
export const NAMED_MATERIALS = new MaterialCatalog()
