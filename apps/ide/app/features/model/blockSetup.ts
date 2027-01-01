import {
  isObject,
  json,
  entityIdentifierIssue,
  textureReference,
  freePath,
  type SetupTaken,
  none
} from './modelSetup'
import {
  Jsonc,
  appendJsoncObjectProperty,
  jsoncNodeValue,
  replaceJsoncValue
} from '@salplabs/json-source'
import { entityShortId, type TemplateFile, type TemplateResult } from './entityTemplates'

/** Where blocks name their textures: `RP/textures/terrain_texture.json`. */
export function terrainTexturePath(resourcePack: string): string {
  return `${resourcePack}/textures/terrain_texture.json`
}

/**
 * Register a block texture in `terrain_texture.json` under `name` (a number
 * when taken by another texture); `existing` is the file's text, or null to
 * start one. Returns the file change and the name the block uses.
 */
export function terrainTextureEdit(
  existing: string | null,
  name: string,
  reference: string
): { text: string; name: string } | { error: string } {
  if (existing === null)
    return {
      name,
      text: json({
        resource_pack_name: 'pack.name',
        texture_name: 'atlas.terrain',
        padding: 8,
        num_mip_levels: 4,
        texture_data: { [name]: { textures: reference } }
      })
    }
  const file = new Jsonc(existing)
  const data = jsoncNodeValue(file, '/texture_data')
  if (data !== undefined && !isObject(data))
    return { error: 'terrain_texture.json has no texture_data to add to.' }
  const entries = isObject(data) ? data : {}
  const same = Object.entries(entries).find(
    ([, value]) => isObject(value) && value.textures === reference
  )
  if (same) return { text: existing, name: same[0] }
  let unique = name
  for (let index = 2; unique in entries; index++) unique = `${name}_${index}`
  const next = isObject(data)
    ? appendJsoncObjectProperty(file, '/texture_data', unique, { textures: reference })
    : appendJsoncObjectProperty(file, '', 'texture_data', {
        [unique]: { textures: reference }
      })
  return next
    ? { text: next.source, name: unique }
    : { error: 'terrain_texture.json has no room for it.' }
}

export type BlockSetupOptions = SetupTaken & {
  identifier: string
  geometryId: string
  behaviorPack: string
  resourcePack: string
  /** Also make a texture (its pixels come from the caller) the block draws on every face. */
  texture: boolean
  /** `terrain_texture.json` as it is now, or null when the pack has none. */
  terrainTexture: string | null
  /** The block's file when the identifier names one already: it draws the model instead. */
  existingBlock?: TemplateFile | null
}

type BlockSetupPlan = TemplateResult & {
  blockPath: string
  texturePath: string | null
}

/**
 * A block that draws `geometryId`, with its texture on every face through
 * `minecraft:material_instances` and registered in `terrain_texture.json`;
 * the block named already (`existingBlock`) is given them instead of a new one.
 */
export function blockSetupPlan(options: BlockSetupOptions): BlockSetupPlan | { error: string } {
  const issue = entityIdentifierIssue(options.identifier)
  if (issue) return { error: issue }
  const short = entityShortId(options.identifier)
  const created: TemplateFile[] = []
  const edited: { path: string; before: string; after: string }[] = []
  const exists = options.exists ?? none
  const texturePath = options.texture
    ? freePath(`${options.resourcePack}/textures/blocks/${short}.png`, exists)
    : null
  let textureName: string | null = null
  if (texturePath) {
    const terrain = terrainTextureEdit(
      options.terrainTexture,
      short,
      textureReference(texturePath, options.resourcePack)
    )
    if ('error' in terrain) return terrain
    textureName = terrain.name
    const path = terrainTexturePath(options.resourcePack)
    if (options.terrainTexture === null) created.push({ path, text: terrain.text })
    else if (terrain.text !== options.terrainTexture)
      edited.push({ path, before: options.terrainTexture, after: terrain.text })
  }
  if (options.existingBlock) {
    const block = options.existingBlock
    const source = new Jsonc(block.text)
    let next = linkBlockGeometryEdit(source, options.geometryId)
    if (next && textureName) next = blockTextureEdit(next, textureName)
    if (!next) return { error: 'This block has no components to draw a model with.' }
    if (next !== source)
      edited.unshift({ path: block.path, before: block.text, after: next.source })
    return { created, edited, blockPath: block.path, texturePath }
  }
  const blockPath = freePath(`${options.behaviorPack}/blocks/${short}.block.json`, exists)
  created.unshift({
    path: blockPath,
    text: json({
      format_version: '1.21.40',
      'minecraft:block': {
        description: {
          identifier: options.identifier,
          menu_category: { category: 'construction' }
        },
        components: {
          'minecraft:geometry': options.geometryId,
          ...(textureName
            ? {
                'minecraft:material_instances': {
                  '*': { texture: textureName, render_method: 'alpha_test' }
                }
              }
            : {})
        }
      }
    })
  })
  return { created, edited, blockPath, texturePath }
}

/** A block-sized geometry: one 16×16×16 cube whose faces each cover a 16×16 texture. */
function blockGeometrySource(identifier: string): string {
  const face = { uv: [0, 0], uv_size: [16, 16] }
  return json({
    format_version: '1.12.0',
    'minecraft:geometry': [
      {
        description: {
          identifier,
          texture_width: 16,
          texture_height: 16,
          visible_bounds_width: 2,
          visible_bounds_height: 2.5,
          visible_bounds_offset: [0, 0.75, 0]
        },
        bones: [
          {
            name: 'block',
            pivot: [0, 0, 0],
            cubes: [
              {
                origin: [-8, 0, -8],
                size: [16, 16, 16],
                uv: { north: face, east: face, south: face, west: face, up: face, down: face }
              }
            ]
          }
        ]
      }
    ]
  })
}

const BLOCK_COMPONENTS = '/minecraft:block/components'

/** The geometry a block draws (`minecraft:geometry`, as a string or `{ identifier }`). */
export function blockGeometryId(block: Jsonc): string | null {
  const value = jsoncNodeValue(block, `${BLOCK_COMPONENTS}/minecraft:geometry`)
  const id = isObject(value) ? value.identifier : value
  return typeof id === 'string' && id.startsWith('geometry.') ? id : null
}

/** Draw `geometryId` for the block (its `minecraft:geometry`); null when the file is no block. */
export function linkBlockGeometryEdit(block: Jsonc, geometryId: string): Jsonc | null {
  const components = jsoncNodeValue(block, BLOCK_COMPONENTS)
  if (!isObject(components)) return null
  const pointer = `${BLOCK_COMPONENTS}/minecraft:geometry`
  const current = components['minecraft:geometry']
  if (isObject(current))
    return current.identifier === geometryId
      ? block
      : replaceJsoncValue(block, `${pointer}/identifier`, geometryId)
  if (current === geometryId) return block
  return current === undefined
    ? appendJsoncObjectProperty(block, BLOCK_COMPONENTS, 'minecraft:geometry', geometryId)
    : replaceJsoncValue(block, pointer, geometryId)
}

/**
 * A new block-sized geometry for a block that draws the default cube: the
 * one it names, or one named after it, which the block then draws.
 */
export function blockGeometrySetupPlan(
  block: TemplateFile,
  resourcePack: string,
  geometryId?: string | null,
  exists: (path: string) => boolean = none
): (TemplateResult & { geometryPath: string; geometryId: string }) | { error: string } {
  const source = new Jsonc(block.text)
  const identifier = jsoncNodeValue(source, '/minecraft:block/description/identifier')
  const id =
    geometryId?.trim() ||
    blockGeometryId(source) ||
    `geometry.${entityShortId(typeof identifier === 'string' ? identifier : 'block')}`
  if (!/^geometry\.[a-z0-9_.]+$/i.test(id)) return { error: 'Use geometry.name for the model.' }
  const file = id
    .replace(/^geometry\./, '')
    .replace(/\./g, '_')
    .toLowerCase()
  const geometryPath = freePath(`${resourcePack}/models/blocks/${file}.geo.json`, exists)
  const after = linkBlockGeometryEdit(source, id)
  if (after === null) return { error: 'Only blocks with components take a geometry.' }
  return {
    created: [{ path: geometryPath, text: blockGeometrySource(id) }],
    edited: after === source ? [] : [{ path: block.path, before: block.text, after: after.source }],
    geometryPath,
    geometryId: id
  }
}

/**
 * Draw the terrain texture `name` on every face of a block without its own
 * per-face instances: `minecraft:material_instances` `*` gets the texture
 * (and `alpha_test` when it is new). Null when the file is no block.
 */
export function blockTextureEdit(block: Jsonc, name: string): Jsonc | null {
  const components = jsoncNodeValue(block, BLOCK_COMPONENTS)
  if (!isObject(components)) return null
  const instances = components['minecraft:material_instances']
  const pointer = `${BLOCK_COMPONENTS}/minecraft:material_instances`
  if (!isObject(instances))
    return appendJsoncObjectProperty(block, BLOCK_COMPONENTS, 'minecraft:material_instances', {
      '*': { texture: name, render_method: 'alpha_test' }
    })
  const all = instances['*']
  if (!isObject(all))
    return appendJsoncObjectProperty(block, pointer, '*', {
      texture: name,
      render_method: 'alpha_test'
    })
  if (all.texture === name) return block
  return all.texture === undefined
    ? appendJsoncObjectProperty(block, `${pointer}/*`, 'texture', name)
    : replaceJsoncValue(block, `${pointer}/*/texture`, name)
}
