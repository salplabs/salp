/**
 * Blocks in Model Studio: the states a block declares, and the model its
 * permutations pick for chosen values (geometry, `bone_visibility`,
 * material instances), resolved by Voxel Studio's block model rules so both
 * studios draw a block the same way.
 */
import type { AttachablePreviewContext } from '@salplabs/editor-model'
import { builtInVanillaBiomeTints } from '~/features/biome/model/vanillaBiomePalette'
import { tintMethodCategory } from '~/features/biome/model/biomeTintResolver'
import type { BiomeTintMethod } from '~/features/biome/model/biomeTintResolver'
import type { BlockModelDefinition } from '~/features/voxel-studio/engine/blockModels'

export type BlockStateValue = string | number | boolean
export type BlockStateDefinition = { name: string; values: BlockStateValue[] }

type Json = Record<string, unknown>
const isObject = (value: unknown): value is Json =>
  !!value && typeof value === 'object' && !Array.isArray(value)

/** Integer ranges list every value up to this many. */
const RANGE_LIMIT = 32

/** A block file's identifier and the states its description declares, with their values. */
export function blockStates(document: unknown): {
  identifier: string | null
  states: BlockStateDefinition[]
} {
  const block =
    isObject(document) && isObject(document['minecraft:block']) ? document['minecraft:block'] : {}
  const description = isObject(block.description) ? block.description : {}
  const states = isObject(description.states) ? description.states : {}
  return {
    identifier: typeof description.identifier === 'string' ? description.identifier : null,
    states: Object.entries(states).flatMap(([name, declared]) => {
      if (Array.isArray(declared)) {
        const values = declared.filter((value): value is BlockStateValue =>
          ['string', 'number', 'boolean'].includes(typeof value)
        )
        return values.length ? [{ name, values }] : []
      }
      const range = isObject(declared) && isObject(declared.values) ? declared.values : null
      const min = Number(range?.min)
      const max = Number(range?.max)
      if (!Number.isInteger(min) || !Number.isInteger(max) || max < min) return []
      return [
        {
          name,
          values: Array.from(
            { length: Math.min(RANGE_LIMIT, max - min + 1) },
            (_, index) => min + index
          )
        }
      ]
    })
  }
}

/** Each state at its first value: what a placed block starts as. */
export function defaultBlockStateValues(
  states: readonly BlockStateDefinition[]
): Record<string, BlockStateValue> {
  return Object.fromEntries(states.map(state => [state.name, state.values[0]!]))
}

/** The entity material a block render method draws like. */
function materialFor(renderMethod: string | undefined): string {
  return renderMethod === 'blend'
    ? 'entity_alphablend'
    : renderMethod === 'alpha_test'
      ? 'entity_alphatest'
      : 'entity'
}

/**
 * A block model's materials as the preview's material context: each material
 * instance's material, texture file, tint and shading; the `*` instance is
 * the default.
 */
export function blockPreviewContext(
  identifier: string,
  model: BlockModelDefinition,
  textureFiles: Readonly<Record<string, string | null>>
): AttachablePreviewContext {
  const materials: Record<string, unknown> = {}
  const materialTexturePaths: Record<string, string> = {}
  const materialTintMethods: Record<string, string> = {}
  const unshadedMaterials: string[] = []
  for (const [instance, material] of Object.entries(model.materials)) {
    const key = instance === '*' ? 'default' : instance
    materials[key] = materialFor(material.renderMethod)
    const file = textureFiles[material.texture]
    if (file) materialTexturePaths[key] = file
    if (material.tintMethod) materialTintMethods[key] = material.tintMethod
    if (material.unshaded) unshadedMaterials.push(key)
  }
  return {
    identifier,
    materials,
    materialTexturePaths,
    materialTintMethods,
    unshadedMaterials
  }
}

/** Leaves the game tints the same in every biome. */
const FIXED_FOLIAGE: Record<string, readonly [number, number, number]> = {
  birch_foliage: [0x80 / 255, 0xa7 / 255, 0x55 / 255],
  evergreen_foliage: [0x61 / 255, 0x99 / 255, 0x61 / 255]
}

let plains: Map<string, readonly [number, number, number]> | null = null

/** The colour a tint method draws in until a biome is picked: the plains', as a new world shows it. */
export function plainsTint(method: string): readonly [number, number, number] | null {
  plains ??= new Map(
    builtInVanillaBiomeTints()
      .filter(tint => tint.biomeId === 'minecraft:plains')
      .map(tint => [
        tint.category,
        [tint.color.r / 255, tint.color.g / 255, tint.color.b / 255] as const
      ])
  )
  return FIXED_FOLIAGE[method] ?? plains.get(tintMethodCategory(method as BiomeTintMethod)) ?? null
}
