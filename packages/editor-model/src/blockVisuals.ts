/**
 * A block's visuals as the Look panel edits them: the block's own geometry
 * and material instances (placed), each permutation that changes them, and
 * how it looks as an item (`minecraft:item_visual`) and inside another block
 * (`minecraft:embedded_visual`). Each is a geometry, its bone visibility and
 * material instances, written in the block file. Edits keep comments and
 * return null when the file no longer has the shape the edit expects.
 */
import {
  appendJsoncObjectProperty,
  childPointer,
  jsoncNodeValue,
  removeJsoncNode,
  renameJsoncProperty,
  replaceJsoncValue
} from '@salpland/json-source'
import {
  fieldText,
  isJsonObject as isObject,
  moveJsoncItem,
  objectBoneRules,
  putJsoncValue,
  type BoneRule,
  type BoneRuleEdits
} from './jsoncEdits'

export type BlockVisualKind = 'placed' | 'item' | 'embedded'

export type BlockVisual = {
  /** `placed`, `item`, `embedded`, or with a permutation `permutation:2` / `permutation:2:item`. */
  id: string
  kind: BlockVisualKind
  /** The permutation setting it, or null for the block's own components. */
  permutation: number | null
  /** The permutation's condition, when it has one. */
  condition: string | null
  /** The object holding its geometry and material instances. */
  base: string
  geometryKey: 'minecraft:geometry' | 'geometry'
  materialsKey: 'minecraft:material_instances' | 'material_instances'
  /** Whether the file declares it; an item or embedded visual otherwise looks as placed. */
  declared: boolean
}

export const BLOCK_RENDER_METHODS = [
  'opaque',
  'alpha_test',
  'alpha_test_single_sided',
  'blend',
  'double_sided',
  'blend_to_opaque',
  'alpha_test_to_opaque',
  'alpha_test_single_sided_to_opaque'
] as const
export const BLOCK_TINT_METHODS = [
  'none',
  'default_foliage',
  'birch_foliage',
  'evergreen_foliage',
  'dry_foliage',
  'grass',
  'water'
] as const
/** Material instance keys that name a face rather than an instance. */
export const BLOCK_FACES = ['*', 'up', 'down', 'north', 'south', 'east', 'west'] as const

export type BlockMaterialFlag = 'face_dimming' | 'isotropic' | 'alpha_masked_tint'
type BlockMaterialField =
  | 'texture'
  | 'render_method'
  | 'tint_method'
  | 'ambient_occlusion'
  | BlockMaterialFlag

export type BlockMaterialInstance = {
  /** A face (`*`, `up`…) or an instance name cube faces use. */
  key: string
  /** The key it reuses, when written as a name instead of an object. */
  alias: string | null
  texture: string | null
  renderMethod: string | null
  tintMethod: string | null
  /** `true`, `false` or an exponent, as written; null when unset. */
  ambientOcclusion: string | null
  flags: Partial<Record<BlockMaterialFlag, boolean>>
}

type BlockVisualModel = {
  /** The geometry identifier, or null when the visual sets none. */
  geometry: string | null
  boneVisibility: BoneRule[]
  materials: BlockMaterialInstance[]
}

const BLOCK = '/minecraft:block'
const COMPONENTS = childPointer(BLOCK, 'components')
const PERMUTATIONS = childPointer(BLOCK, 'permutations')
const permutationPointer = (index: number) => childPointer(PERMUTATIONS, index)
const VISUAL_KEYS: Record<Exclude<BlockVisualKind, 'placed'>, string> = {
  item: 'minecraft:item_visual',
  embedded: 'minecraft:embedded_visual'
}

function block(document: unknown) {
  return isObject(document) && isObject(document['minecraft:block'])
    ? document['minecraft:block']
    : {}
}

/**
 * The visuals of a block file, in the order they apply: the block's own,
 * each permutation that changes geometry or material instances (a later
 * one wins), then the item and embedded visuals, listed even when the file
 * does not declare them (they then look as placed).
 */
export function blockVisuals(document: unknown): BlockVisual[] {
  const root = block(document)
  const components = isObject(root.components) ? root.components : {}
  const permutations = Array.isArray(root.permutations) ? root.permutations : []
  const visuals: BlockVisual[] = [
    {
      id: 'placed',
      kind: 'placed',
      permutation: null,
      condition: null,
      base: COMPONENTS,
      geometryKey: 'minecraft:geometry',
      materialsKey: 'minecraft:material_instances',
      declared: true
    }
  ]
  const nested = (
    kind: Exclude<BlockVisualKind, 'placed'>,
    permutation: number | null,
    condition: string | null,
    base: string,
    declared: boolean
  ): BlockVisual => ({
    id: permutation === null ? kind : `permutation:${permutation}:${kind}`,
    kind,
    permutation,
    condition,
    base: childPointer(base, VISUAL_KEYS[kind]),
    geometryKey: 'geometry',
    materialsKey: 'material_instances',
    declared
  })
  const later: BlockVisual[] = []
  permutations.forEach((permutation, index) => {
    if (!isObject(permutation) || !isObject(permutation.components)) return
    const condition = typeof permutation.condition === 'string' ? permutation.condition : null
    const base = childPointer(permutationPointer(index), 'components')
    const own = permutation.components
    if ('minecraft:geometry' in own || 'minecraft:material_instances' in own)
      visuals.push({
        id: `permutation:${index}`,
        kind: 'placed',
        permutation: index,
        condition,
        base,
        geometryKey: 'minecraft:geometry',
        materialsKey: 'minecraft:material_instances',
        declared: true
      })
    for (const kind of ['item', 'embedded'] as const)
      if (isObject(own[VISUAL_KEYS[kind]])) later.push(nested(kind, index, condition, base, true))
  })
  for (const kind of ['item', 'embedded'] as const)
    visuals.push(nested(kind, null, null, COMPONENTS, isObject(components[VISUAL_KEYS[kind]])))
  return [...visuals, ...later]
}

/** The value at `pointer` in a parsed document. */
function at(document: unknown, pointer: string): unknown {
  let value = document
  for (const segment of pointer.split('/').slice(1)) {
    const key = segment.replace(/~1/g, '/').replace(/~0/g, '~')
    value = Array.isArray(value) ? value[Number(key)] : isObject(value) ? value[key] : undefined
  }
  return value
}

/** A visual's geometry, bone visibility and material instances in a parsed block file. */
export function readBlockVisual(visual: BlockVisual, document: unknown): BlockVisualModel {
  const base = at(document, visual.base)
  const owner = isObject(base) ? base : {}
  const geometry = owner[visual.geometryKey]
  const options = isObject(geometry) ? geometry : {}
  const identifier = typeof geometry === 'string' ? geometry : options.identifier
  const visibility = isObject(options.bone_visibility) ? options.bone_visibility : {}
  const instances = isObject(owner[visual.materialsKey]) ? owner[visual.materialsKey] : {}
  return {
    geometry: typeof identifier === 'string' ? identifier : null,
    boneVisibility: Object.entries(visibility).map(([pattern, value]) => ({
      pattern,
      value: fieldText(value)
    })),
    materials: Object.entries(instances as Record<string, unknown>).map(([key, value]) => {
      const instance = isObject(value) ? value : {}
      const flags: BlockMaterialInstance['flags'] = {}
      for (const flag of ['face_dimming', 'isotropic', 'alpha_masked_tint'] as const)
        if (typeof instance[flag] === 'boolean') flags[flag] = instance[flag] as boolean
      return {
        key,
        alias: typeof value === 'string' ? value : null,
        texture: typeof instance.texture === 'string' ? instance.texture : null,
        renderMethod: typeof instance.render_method === 'string' ? instance.render_method : null,
        tintMethod: typeof instance.tint_method === 'string' ? instance.tint_method : null,
        ambientOcclusion:
          instance.ambient_occlusion === undefined ? null : fieldText(instance.ambient_occlusion),
        flags
      }
    })
  }
}

/**
 * Follow material aliases to a concrete instance. A longer chain than
 * the number of instances can only revisit an alias.
 */
export function resolveBlockMaterial<T>(
  instances: ReadonlyMap<string, T | string>,
  key: string
): T | undefined {
  for (let hops = 0; hops < instances.size; hops++) {
    const value = instances.get(key)
    if (typeof value !== 'string') return value
    key = value
  }
  return undefined
}

/** Edits of one of a block's visuals in its file's text. */
export function blockVisualEdits(visual: BlockVisual) {
  const geometry = childPointer(visual.base, visual.geometryKey)
  const materials = childPointer(visual.base, visual.materialsKey)
  const instance = (key: string) => childPointer(materials, key)
  /** The geometry as an object, so options such as `bone_visibility` can join it. */
  const geometryObject = (source: string) => {
    const value = jsoncNodeValue(source, geometry)
    if (isObject(value)) return source
    return typeof value === 'string'
      ? replaceJsoncValue(source, geometry, { identifier: value })
      : null
  }
  const boneVisibility: BoneRuleEdits = objectBoneRules(geometry, 'bone_visibility', {
    literal: true,
    prepare: geometryObject
  })
  return {
    /** Draw another geometry, keeping the geometry's options. */
    setGeometry(source: string, identifier: string): string | null {
      if (!identifier.trim()) return null
      const value = jsoncNodeValue(source, geometry)
      return isObject(value)
        ? putJsoncValue(source, geometry, ['identifier'], identifier)
        : putJsoncValue(source, visual.base, [visual.geometryKey], identifier)
    },
    boneVisibility,

    /** A new instance for a face or a named instance; null when the key is taken. */
    addMaterial(source: string, key: string, value: Record<string, unknown>): string | null {
      if (!key.trim() || jsoncNodeValue(source, instance(key)) !== undefined) return null
      return putJsoncValue(source, visual.base, [visual.materialsKey, key], value)
    },
    renameMaterial(source: string, from: string, to: string): string | null {
      const name = to.trim()
      let next = renameJsoncProperty(source, instance(from), name)
      if (!next) return null
      const instances = jsoncNodeValue(next, materials)
      if (!isObject(instances)) return null
      for (const [key, value] of Object.entries(instances)) {
        if (value !== from) continue
        next = replaceJsoncValue(next, instance(key), name)
        if (!next) return null
      }
      return next
    },
    removeMaterial(source: string, key: string): string | null {
      return removeJsoncNode(source, instance(key))
    },
    /** Set one field of an instance; `undefined` removes it. An alias cannot take fields. */
    setMaterialField(
      source: string,
      key: string,
      field: BlockMaterialField,
      value: string | number | boolean | undefined
    ): string | null {
      if (!isObject(jsoncNodeValue(source, instance(key)))) return null
      return putJsoncValue(source, instance(key), [field], value)
    },
    /**
     * Make an instance reuse another's (`"north": "*"`), or, with null, give
     * it its own: a copy of what it reused.
     */
    setMaterialAlias(source: string, key: string, target: string | null): string | null {
      if (target !== null)
        return target === key ? null : replaceJsoncValue(source, instance(key), target)
      const instances = jsoncNodeValue(source, materials)
      if (!isObject(instances) || typeof instances[key] !== 'string') return source
      const reused = resolveBlockMaterial(new Map(Object.entries(instances)), key)
      return replaceJsoncValue(source, instance(key), isObject(reused) ? reused : {})
    },

    /** A permutation's condition. */
    setCondition(source: string, condition: string): string | null {
      if (visual.permutation === null || !condition.trim()) return null
      return putJsoncValue(source, permutationPointer(visual.permutation), ['condition'], condition)
    },

    /**
     * Give an item or embedded visual its own look: the block's placed
     * geometry and material instances, copied.
     */
    adoptPlaced(source: string): string | null {
      if (visual.kind === 'placed' || visual.permutation !== null) return null
      const geometryValue = jsoncNodeValue(source, childPointer(COMPONENTS, 'minecraft:geometry'))
      const materialValue = jsoncNodeValue(
        source,
        childPointer(COMPONENTS, 'minecraft:material_instances')
      )
      const value: Record<string, unknown> = {}
      if (geometryValue !== undefined) value.geometry = geometryValue
      if (materialValue !== undefined) value.material_instances = materialValue
      return jsoncNodeValue(source, visual.base) === undefined
        ? appendJsoncObjectProperty(source, COMPONENTS, VISUAL_KEYS[visual.kind], value)
        : null
    }
  }
}

export type BlockVisualEdits = ReturnType<typeof blockVisualEdits>

/** Whether the block can sit in a flower pot, where its embedded visual draws. */
export function isFlowerPottable(document: unknown): boolean {
  const root = block(document)
  return isObject(root.components) && 'minecraft:flower_pottable' in root.components
}

/** Let the block sit in a flower pot. */
export function addFlowerPottable(source: string): string | null {
  if (jsoncNodeValue(source, childPointer(COMPONENTS, 'minecraft:flower_pottable')) !== undefined)
    return source
  return putJsoncValue(source, COMPONENTS, ['minecraft:flower_pottable'], {})
}

/** Move a permutation: a later one wins the components they share. */
export function moveBlockPermutation(source: string, from: number, to: number): string | null {
  return moveJsoncItem(source, PERMUTATIONS, from, to)
}
