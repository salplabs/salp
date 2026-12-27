/**
 * Entity material traits: how a material named by a client entity draws,
 * read from what it resolves to. The project's language session resolves
 * vanilla's and the pack's `.material` files (inheritance, merging, list
 * operations); this only maps the result to what the preview can draw.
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

/** What a material ends up with once everything it inherits is applied (`ResolvedMaterial` of the protocol). */
export type MaterialFacts = {
  name: string
  /** The parent nothing defines, where the inheritance ends early. */
  unknownParent: string | null
  defines: readonly string[]
  states: readonly string[]
  blendDst: string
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
  const defines = new Set(material.defines)
  const states = new Set(material.states)
  const some = (...names: string[]) => names.some(name => defines.has(name))
  const traits: MaterialTraits = {
    blend: states.has('Blending')
      ? material.blendDst === 'One'
        ? 'additive'
        : 'blend'
      : defines.has('ALPHA_TEST')
        ? 'cutout'
        : 'opaque',
    doubleSided: states.has('DisableCulling'),
    emissive: some('USE_EMISSIVE', 'USE_ONLY_EMISSIVE'),
    colorMask: some('USE_COLOR_MASK', 'MULTI_COLOR_TINT'),
    layered: some(
      'USE_MULTITEXTURE',
      'MASKED_MULTITEXTURE',
      'COLOR_SECOND_TEXTURE',
      'MULTIPLICATIVE_TINT'
    ),
    glint: defines.has('GLINT'),
    uvAnim: defines.has('USE_UV_ANIM')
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
