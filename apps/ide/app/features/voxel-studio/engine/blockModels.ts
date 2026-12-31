import type { WorldBlockLibrary } from '@salplabs/ide-runtime/protocol'
import { Molang, type MolangEnvironment, type MolangValue } from '@salplabs/molang'
import type { BedrockFace, BedrockGeometry, Vec3 } from '@salplabs/model-viewer/core'
import { rotationMat4, type Mat4 } from '@salplabs/model-viewer/core'
import type { StudioBlock } from './studioTypes'
import { resolveVanillaBlockModel } from './vanillaBlockModels'
import {
  BUILTIN_BLOCK_GEOMETRY_FORMAT,
  builtinBlockGeometry
} from '~/features/shared/vanillaModelCatalog'
import {
  geometryEntryFromValue,
  geometryFormatVersion,
  geometryParentLookup
} from '@salplabs/editor-model'

export type BlockModelMaterial = {
  texture: string
  renderMethod?: 'opaque' | 'alpha_test' | 'blend'
  /** Vanilla terrain animation strips use their first square frame. */
  firstFrame?: boolean
  doubleSided?: boolean
  /** The biome colour the material takes (`grass`, `birch_foliage`). */
  tintMethod?: string
  /** `face_dimming: false`: every side draws at the same brightness. */
  unshaded?: boolean
}

/** Authored Bedrock block units, relative to the center of the occupied voxel. */
type BlockModelTransform = {
  translation: Vec3
  rotation: Vec3
  scale: Vec3
  rotationPivot: Vec3
  scalePivot: Vec3
}

/** Both vanilla special blocks and pack geometry use the entity geometry compiler. */
export type BlockModelDefinition = {
  geometry: BedrockGeometry
  /** The `format_version` of the file declaring the geometry, when it comes from one. */
  geometryFormat?: string | null
  materials: Record<string, BlockModelMaterial>
  transform?: BlockModelTransform
}

const molang = new Molang({}, { useCache: true, dynamicPaths: true })

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
}

function vector(value: unknown, fallback: Vec3): Vec3 {
  const object = record(value)
  const values = Array.isArray(value) ? value : object ? [object.x, object.y, object.z] : []
  return [0, 1, 2].map(axis =>
    typeof values[axis] === 'number' && Number.isFinite(values[axis])
      ? values[axis]
      : fallback[axis]
  ) as Vec3
}

function stateEnvironment(block: StudioBlock): MolangEnvironment {
  const state = (name: string): MolangValue => {
    const value = block.states?.[name]
    return typeof value === 'boolean'
      ? Number(value)
      : typeof value === 'number' || typeof value === 'string'
        ? value
        : 0
  }
  const query = {
    block_state: state,
    block_property: state,
    has_block_state: (name: string) => Number(Object.hasOwn(block.states ?? {}, name))
  }
  return { query, q: query }
}

function visible(value: unknown, environment: MolangEnvironment): boolean {
  if (typeof value === 'string') return Boolean(molang.executeIn(value, environment))
  return value !== false && value !== 0
}

/**
 * The library's geometry documents by identifier. A legacy `child:parent`
 * definition is listed under its full name and found by its own. Libraries
 * are replaced, not mutated, so the index is kept per library.
 */
const geometryDocuments = new WeakMap<object, (identifier: string) => unknown>()
function geometryDocument(library: WorldBlockLibrary, identifier: string): unknown {
  const geometries = library.geometries
  if (!geometries) return undefined
  let find = geometryDocuments.get(geometries)
  if (!find) {
    const inherited = new Map<string, string>()
    for (const key of Object.keys(geometries)) {
      const [base] = key.split(':')
      if (base !== key && !inherited.has(base!)) inherited.set(base!, key)
    }
    find = id => geometries[id] ?? geometries[inherited.get(id) ?? '']
    geometryDocuments.set(geometries, find)
  }
  return find(identifier)
}

/** The shared geometry selection, with what `child:parent` geometry inherits. */
function geometryFor(library: WorldBlockLibrary, identifier: string): BedrockGeometry | null {
  const document = geometryDocument(library, identifier)
  if (!document) return builtinBlockGeometry(identifier)
  const parent = geometryParentLookup(id => geometryDocument(library, id))
  const entry = geometryEntryFromValue(document, identifier, { parent })
  return entry as BedrockGeometry | null
}

function renderMethod(value: unknown): BlockModelMaterial['renderMethod'] {
  if (typeof value !== 'string') return 'opaque'
  if (value.startsWith('blend')) return 'blend'
  if (value.startsWith('alpha_test')) return 'alpha_test'
  return 'opaque'
}

/** A texture path as materials name it: from the pack's root, without its extension. */
const textureReference = (path: string) =>
  path.replace(/^\/+/, '').replace(/\.(?:png|jpe?g|webp|tga)$/i, '')

/** The texture path a material's `texture` names: through `terrain_texture.json`, else as written. */
export const terrainReference = (name: string, textures: WorldBlockLibrary['textures']) =>
  textureReference(textures[name.replace(/^textures\//, '')] ?? textures[name] ?? name)

function modelMaterials(
  value: unknown,
  library: WorldBlockLibrary
): Record<string, BlockModelMaterial> {
  const source = record(value) ?? {}
  const materials: Record<string, BlockModelMaterial> = {}
  const resolve = (name: string, visited = new Set<string>()): BlockModelMaterial | undefined => {
    if (materials[name]) return materials[name]
    if (visited.has(name)) return undefined
    visited.add(name)
    const authored = source[name]
    if (typeof authored === 'string') return resolve(authored, visited)
    const material = record(authored)
    if (!material || typeof material.texture !== 'string') return undefined
    return {
      texture: terrainReference(material.texture, library.textures),
      renderMethod: renderMethod(material.render_method),
      ...(['double_sided', 'alpha_test', 'alpha_test_to_opaque'].includes(
        String(material.render_method)
      )
        ? { doubleSided: true }
        : {}),
      ...(typeof material.tint_method === 'string' && material.tint_method !== 'none'
        ? { tintMethod: material.tint_method }
        : {}),
      ...(material.face_dimming === false ? { unshaded: true } : {})
    }
  }
  for (const name of Object.keys(source)) {
    const material = resolve(name)
    if (material) materials[name] = material
  }
  return materials
}

/** Material names on authored faces take precedence, then face keys, then '*'. */
export function blockModelMaterial(
  model: BlockModelDefinition,
  materialInstance: string | null,
  face?: BedrockFace | null
): BlockModelMaterial | undefined {
  return (
    (materialInstance ? model.materials[materialInstance] : undefined) ??
    (face ? model.materials[face] : undefined) ??
    model.materials['*']
  )
}

/** A block permutation under chosen states: its condition, whether it applies, and what it sets. */
export type BlockPermutationMatch = {
  index: number
  condition: string | null
  applies: boolean
  components: string[]
}

/**
 * The block's permutations in file order under `block`'s states. Every one
 * that applies merges its components over the earlier ones, so a later
 * permutation wins a component they share.
 */
export function blockPermutations(
  block: StudioBlock,
  library: WorldBlockLibrary
): BlockPermutationMatch[] {
  const environment = stateEnvironment(block)
  return (library.blockModels?.[block.name]?.permutations ?? []).map((permutation, index) => {
    const condition = typeof permutation.condition === 'string' ? permutation.condition : null
    let applies = false
    try {
      applies = condition !== null && visible(condition, environment)
    } catch {
      applies = false
    }
    return { index, condition, applies, components: Object.keys(permutation.components ?? {}) }
  })
}

/** The block's components under `block`'s states: its own, with each applying permutation's over them. */
export function resolvedBlockComponents(
  block: StudioBlock,
  library: WorldBlockLibrary
): Record<string, unknown> | null {
  const definition = library.blockModels?.[block.name]
  if (!definition) return null
  const environment = stateEnvironment(block)
  const components = { ...definition.components }
  for (const permutation of definition.permutations ?? [])
    if (typeof permutation.condition === 'string' && visible(permutation.condition, environment))
      Object.assign(components, permutation.components)
  return components
}

/** Which look of a block to draw: placed, as an item, or inside another block. */
export type BlockVisualKind = 'placed' | 'item' | 'embedded'

const VISUAL_COMPONENTS = {
  item: 'minecraft:item_visual',
  embedded: 'minecraft:embedded_visual'
} as const

/**
 * A condition on a block's states (`q.block_state('open')`), as permutations
 * and bone visibility read it: true, false, or null when it does not evaluate.
 */
export function blockConditionHolds(
  expression: string | boolean | number | null | undefined,
  block: StudioBlock
): boolean | null {
  if (expression === null || expression === undefined) return true
  try {
    return visible(expression, stateEnvironment(block))
  } catch {
    return null
  }
}

/**
 * Resolve state-selected pack geometry without changing the retained source
 * JSON. An item or embedded look draws its visual's geometry and material
 * instances, or the placed ones where it declares none.
 */
export function resolveCustomBlockModel(
  block: StudioBlock,
  library: WorldBlockLibrary,
  visual: BlockVisualKind = 'placed'
): BlockModelDefinition | null {
  const definition = library.blockModels?.[block.name]
  if (!definition) return null
  const environment = stateEnvironment(block)
  const components = { ...definition.components }
  for (const permutation of definition.permutations ?? []) {
    if (typeof permutation.condition === 'string' && visible(permutation.condition, environment)) {
      Object.assign(components, permutation.components)
    }
  }
  const look = visual === 'placed' ? undefined : record(components[VISUAL_COMPONENTS[visual]])
  if (look) {
    if (look.geometry !== undefined) components['minecraft:geometry'] = look.geometry
    if (look.material_instances !== undefined)
      components['minecraft:material_instances'] = look.material_instances
  }
  const geometryComponent = components['minecraft:geometry']
  const geometryOptions = record(geometryComponent)
  const identifier =
    typeof geometryComponent === 'string' ? geometryComponent : geometryOptions?.identifier
  if (typeof identifier !== 'string') return null
  let geometry = geometryFor(library, identifier)
  if (!geometry) return null
  const boneVisibility = record(geometryOptions?.bone_visibility)
  if (boneVisibility) {
    geometry = {
      ...geometry,
      bones: geometry.bones?.map(bone =>
        !visible(boneVisibility[bone.name ?? ''], environment)
          ? { ...bone, cubes: [], poly_mesh: undefined, texture_meshes: undefined }
          : bone
      )
    }
  }
  const transformation = record(components['minecraft:transformation'])
  const document = geometryDocument(library, identifier)
  return {
    geometry,
    geometryFormat: document ? geometryFormatVersion(document) : BUILTIN_BLOCK_GEOMETRY_FORMAT,
    materials: modelMaterials(components['minecraft:material_instances'], library),
    ...(transformation
      ? {
          transform: {
            translation: vector(transformation.translation, [0, 0, 0]),
            rotation: vector(transformation.rotation, [0, 0, 0]),
            scale: vector(transformation.scale, [1, 1, 1]),
            rotationPivot: vector(transformation.rotation_pivot, [0, 0, 0]),
            scalePivot: vector(transformation.scale_pivot, [0, 0, 0])
          }
        }
      : {})
  }
}

export function resolveBlockModel(
  block: StudioBlock,
  library: WorldBlockLibrary | null,
  inventory = false
): BlockModelDefinition | null {
  return (
    (library ? resolveCustomBlockModel(block, library) : null) ??
    resolveVanillaBlockModel(block, library, inventory)
  )
}

/**
 * Place compiler viewer-space texels into a voxel's local 0..16 coordinates.
 * Minecraft applies scale, rotation, then translation about the block center;
 * model-viewer reflects authored X and negates X/Y Euler rotations.
 */
export function blockModelMatrix(model: BlockModelDefinition): Mat4 {
  const t = model.transform
  if (!t) return [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 8, 0, 8, 1]
  const m = rotationMat4([-t.rotation[0], -t.rotation[1], t.rotation[2]])
  const [sx, sy, sz] = t.scale
  const rx = -16 * t.rotationPivot[0],
    ry = 8 + 16 * t.rotationPivot[1],
    rz = 16 * t.rotationPivot[2]
  // R * (S * v + (I-S) * scalePivot - rotationPivot) + rotationPivot + translation.
  const x = -16 * t.scalePivot[0] * (1 - sx) - rx
  const y = (8 + 16 * t.scalePivot[1]) * (1 - sy) - ry
  const z = 16 * t.scalePivot[2] * (1 - sz) - rz
  m[12] = 8 - 16 * t.translation[0] + rx + m[0] * x + m[4] * y + m[8] * z
  m[13] = 16 * t.translation[1] + ry + m[1] * x + m[5] * y + m[9] * z
  m[14] = 8 + 16 * t.translation[2] + rz + m[2] * x + m[6] * y + m[10] * z
  for (let i = 0; i < 3; i++) {
    m[i] = m[i]! * sx
    m[4 + i] = m[4 + i]! * sy
    m[8 + i] = m[8 + i]! * sz
  }
  return m
}
