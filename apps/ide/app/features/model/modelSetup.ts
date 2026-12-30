/**
 * Starting points for a model: a client entity or block for a geometry
 * nothing shows, a geometry for an entity or block that draws none, and new
 * or existing animations,
 * animation controllers and render controllers for an entity. Each returns
 * the files to create and the comment-preserving edits that link them, or a
 * reason it does not fit; the studio writes them as one undo step.
 */
import {
  Jsonc,
  appendJsoncObjectProperty,
  childPointer,
  jsoncNodeValue,
  replaceJsoncValue
} from '@salpland/json-source'
import {
  appendDescriptionItem,
  descriptionValue,
  setDescriptionValue
} from './entityDescriptionEdits'
import { entityShortId, type TemplateFile, type TemplateResult } from './entityTemplates'

/** Vanilla's render controller that draws `Geometry.default` with `Texture.default`. */
export const VANILLA_RENDER_CONTROLLER = 'controller.render.default'

const PACK_FOLDERS =
  'entity|attachables|models|textures|animations|animation_controllers|render_controllers'

type Json = Record<string, unknown>
const isObject = (value: unknown): value is Json =>
  !!value && typeof value === 'object' && !Array.isArray(value)
const json = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`

/**
 * The resource pack folder holding a file (`RP/models/entity/pig.geo.json`
 * → `RP`); the project's resource pack root when the path says nothing or
 * is vanilla's.
 */
export function resourcePackOf(path: string, packRoot?: string | null): string {
  // Vanilla files are read-only: what the studio makes for them goes into the project.
  if (path.startsWith('__vanilla__/')) return packRoot ?? 'RP'
  if (packRoot && (path === packRoot || path.startsWith(`${packRoot}/`))) return packRoot
  const match = new RegExp(`^(.*?)/(?:${PACK_FOLDERS})/`).exec(path)
  return match?.[1] ?? packRoot ?? 'RP'
}

/** `geometry.pig.v1.8` → `pig`, `geometry.demo.pig` (namespace `demo`) → `pig`. */
export function geometryShortName(geometryId: string, namespace?: string | null): string {
  const parts = geometryId.replace(/^geometry\./, '').split('.')
  if (namespace && parts.length > 1 && parts[0] === namespace) parts.shift()
  return entityShortId(parts[0] || 'model') || 'model'
}

/** The identifier a new entity for `geometryId` starts with: `demo:pig`. */
export function suggestEntityIdentifier(geometryId: string, namespace?: string | null): string {
  return `${namespace?.trim() || 'custom'}:${geometryShortName(geometryId, namespace)}`
}

/** Why an identifier cannot name an entity, or null when it can. */
export function entityIdentifierIssue(identifier: string): string | null {
  if (!identifier.trim()) return 'Name the entity.'
  if (!/^[a-z0-9_.-]+:[a-z0-9_./-]+$/.test(identifier))
    return 'Use namespace:name, in lowercase letters, digits and _.'
  if (identifier.startsWith('minecraft:')) return 'minecraft: is the game’s own namespace.'
  return null
}

/** A texture reference as entities write it: `RP/textures/entity/pig.png` → `textures/entity/pig`. */
export function textureReference(path: string, pack: string): string {
  return path
    .slice(path.startsWith(`${pack}/`) ? pack.length + 1 : 0)
    .replace(/\.(png|tga|jpe?g)$/i, '')
}

/** `path`, or the first of `path_2`, `path_3`… (before the extensions) that `exists` says is free. */
export function freePath(path: string, exists: (path: string) => boolean): string {
  const slash = path.lastIndexOf('/') + 1
  const dot = path.indexOf('.', slash)
  const [stem, extensions] = dot < 0 ? [path, ''] : [path.slice(0, dot), path.slice(dot)]
  let free = path
  for (let index = 2; exists(free); index++) free = `${stem}_${index}${extensions}`
  return free
}

/** `id`, or the first of `id_2`, `id_3`… that is not `taken`. */
function freeId(id: string, taken: (id: string) => boolean): string {
  let free = id
  for (let index = 2; taken(free); index++) free = `${id}_${index}`
  return free
}

/** What a setup must not clash with: files the project has and identifiers it declares. */
export type SetupTaken = {
  exists?: (path: string) => boolean
  taken?: (id: string) => boolean
}
const none = () => false

export type EntitySetupOptions = SetupTaken & {
  identifier: string
  geometryId: string
  /** The resource pack folder the files go into. */
  pack: string
  /** Also make a texture (its pixels come from the caller) and name it `default`. */
  texture: boolean
  /** Also start an animation file with an `idle` clip, named in the entity. */
  animation: boolean
}

type EntitySetupPlan = {
  created: TemplateFile[]
  entityPath: string
  /** Where the new texture goes, when one was asked for. */
  texturePath: string | null
  animationPath: string | null
}

const ownRenderController = (geometry = 'Geometry.default') => ({
  geometry,
  materials: [{ '*': 'Material.default' }],
  textures: ['Texture.default']
})

/** A client entity that shows `geometryId`, and the files it asks for. */
export function entitySetupPlan(options: EntitySetupOptions): EntitySetupPlan | { error: string } {
  const issue = entityIdentifierIssue(options.identifier)
  if (issue) return { error: issue }
  const short = entityShortId(options.identifier)
  const pack = options.pack
  const exists = options.exists ?? none
  const taken = options.taken ?? none
  const created: TemplateFile[] = []
  const texturePath = options.texture
    ? freePath(`${pack}/textures/entity/${short}.png`, exists)
    : null
  const animationPath = options.animation
    ? freePath(`${pack}/animations/${short}.animation.json`, exists)
    : null
  const idle = freeId(`animation.${short}.idle`, taken)
  if (animationPath)
    created.push({
      path: animationPath,
      text: json({
        format_version: '1.8.0',
        animations: { [idle]: { loop: true, animation_length: 1, bones: {} } }
      })
    })
  const description: Json = {
    identifier: options.identifier,
    materials: { default: 'entity_alphatest' },
    ...(texturePath ? { textures: { default: textureReference(texturePath, pack) } } : {}),
    geometry: { default: options.geometryId },
    ...(animationPath ? { animations: { idle } } : {}),
    // Vanilla's default; the Parts panel makes an own controller from it later.
    render_controllers: [VANILLA_RENDER_CONTROLLER],
    spawn_egg: { base_color: '#53755a', overlay_color: '#c9d9a6' }
  }
  const entityPath = freePath(`${pack}/entity/${short}.entity.json`, exists)
  created.unshift({
    path: entityPath,
    text: json({ format_version: '1.10.0', 'minecraft:client_entity': { description } })
  })
  return { created, entityPath, texturePath, animationPath }
}

/** Vanilla's render controller for held and worn items: `Geometry.default`, with the enchantment glint. */
export const VANILLA_ITEM_RENDER_CONTROLLER = 'controller.render.item_default'

/** Why an identifier cannot name an attachable, or null; vanilla items may be restyled. */
export function attachableIdentifierIssue(identifier: string): string | null {
  if (!identifier.trim()) return 'Name the item.'
  if (!/^[a-z0-9_.-]+:[a-z0-9_./-]+$/.test(identifier))
    return 'Use namespace:name, in lowercase letters, digits and _.'
  return null
}

export type AttachableSetupOptions = Omit<EntitySetupOptions, 'animation'> & {
  /** The behavior pack folder a new item goes into, or null to make none. */
  itemPack: string | null
}

type AttachableSetupPlan = {
  created: TemplateFile[]
  attachablePath: string
  texturePath: string | null
  itemPath: string | null
}

/**
 * An attachable that shows `geometryId` when its item is held or worn (on
 * vanilla's item controller, so enchanted items glint) and, for a new item,
 * the item it dresses, in the behavior pack. `minecraft:` items keep theirs.
 */
export function attachableSetupPlan(
  options: AttachableSetupOptions
): AttachableSetupPlan | { error: string } {
  const issue = attachableIdentifierIssue(options.identifier)
  if (issue) return { error: issue }
  const short = entityShortId(options.identifier)
  const pack = options.pack
  const exists = options.exists ?? none
  const created: TemplateFile[] = []
  const texturePath = options.texture
    ? freePath(`${pack}/textures/entity/${short}.png`, exists)
    : null
  const vanillaItem = options.identifier.startsWith('minecraft:')
  const itemPath =
    options.itemPack && !vanillaItem
      ? freePath(`${options.itemPack}/items/${short}.item.json`, exists)
      : null
  if (itemPath)
    created.push({
      path: itemPath,
      text: json({
        format_version: '1.21.40',
        'minecraft:item': {
          description: {
            identifier: options.identifier,
            menu_category: { category: 'equipment' }
          },
          components: { 'minecraft:max_stack_size': 1 }
        }
      })
    })
  const attachablePath = freePath(`${pack}/attachables/${short}.attachable.json`, exists)
  created.unshift({
    path: attachablePath,
    text: json({
      format_version: '1.10.0',
      'minecraft:attachable': {
        description: {
          identifier: options.identifier,
          materials: { default: 'entity_alphatest', enchanted: 'entity_alphatest_glint' },
          textures: {
            ...(texturePath ? { default: textureReference(texturePath, pack) } : {}),
            enchanted: 'textures/misc/enchanted_item_glint'
          },
          geometry: { default: options.geometryId },
          render_controllers: [VANILLA_ITEM_RENDER_CONTROLLER]
        }
      }
    })
  })
  return { created, attachablePath, texturePath, itemPath }
}

/** A geometry with one `root` bone, ready for cubes. */
function geometrySource(identifier: string, size = { width: 64, height: 64 }): string {
  return json({
    format_version: '1.12.0',
    'minecraft:geometry': [
      {
        description: {
          identifier,
          texture_width: size.width,
          texture_height: size.height,
          visible_bounds_width: 2,
          visible_bounds_height: 2.5,
          visible_bounds_offset: [0, 0.75, 0]
        },
        bones: [{ name: 'root', pivot: [0, 0, 0] }]
      }
    ]
  })
}

/** The geometry an entity names as `default` (or first), if any. */
function entityGeometryId(entity: Jsonc): string | null {
  const geometry = descriptionValue(entity, ['geometry'])
  if (!isObject(geometry)) return null
  const id = typeof geometry.default === 'string' ? geometry.default : Object.values(geometry)[0]
  return typeof id === 'string' && id.startsWith('geometry.') ? id : null
}

/** The entity's identifier, or null. */
export function entityIdentifier(entity: Jsonc): string | null {
  const identifier = descriptionValue(entity, ['identifier'])
  return typeof identifier === 'string' ? identifier : null
}

/**
 * A new geometry for an entity that draws none: the one it already names
 * (`geometry.default`), or one named after it, which the entity then names.
 */
export function geometrySetupPlan(
  entity: TemplateFile,
  pack: string,
  geometryId?: string | null,
  exists: (path: string) => boolean = none
): (TemplateResult & { geometryPath: string; geometryId: string }) | { error: string } {
  const source = new Jsonc(entity.text)
  const named = entityGeometryId(source)
  const identifier = entityIdentifier(source)
  const id = geometryId?.trim() || named || `geometry.${entityShortId(identifier ?? 'model')}`
  if (!/^geometry\.[a-z0-9_.]+$/i.test(id)) return { error: 'Use geometry.name for the model.' }
  const file = id
    .replace(/^geometry\./, '')
    .replace(/\./g, '_')
    .toLowerCase()
  const geometryPath = freePath(`${pack}/models/entity/${file}.geo.json`, exists)
  const linked = linkGeometryEdit(source, id)
  if ('error' in linked) return linked
  return {
    created: [{ path: geometryPath, text: geometrySource(id) }],
    edited:
      linked.file === source
        ? []
        : [{ path: entity.path, before: entity.text, after: linked.file.source }],
    geometryPath,
    geometryId: id
  }
}

/** Name `geometryId` in the entity: as `default` when free, else after the geometry. */
export function linkGeometryEdit(
  entity: Jsonc,
  geometryId: string
): { file: Jsonc; key: string } | { error: string } {
  const geometry = descriptionValue(entity, ['geometry'])
  const names = isObject(geometry) ? geometry : {}
  const existing = Object.entries(names).find(([, id]) => id === geometryId)
  if (existing) return { file: entity, key: existing[0] }
  let key = 'default' in names ? geometryShortName(geometryId) : 'default'
  for (let index = 2; key in names; index++) key = `${geometryShortName(geometryId)}_${index}`
  const file = setDescriptionValue(entity, ['geometry', key], geometryId)
  return file ? { file, key } : { error: 'The entity file has no room for the geometry.' }
}

/** Name a texture in the entity: as `default` when free, else after its file. */
export function linkTextureEdit(
  entity: Jsonc,
  reference: string
): { file: Jsonc; key: string } | { error: string } {
  const textures = descriptionValue(entity, ['textures'])
  const names = isObject(textures) ? textures : {}
  const existing = Object.entries(names).find(([, value]) => value === reference)
  if (existing) return { file: entity, key: existing[0] }
  const base = entityShortId(reference.split('/').pop() ?? 'texture')
  let key = 'default' in names ? base : 'default'
  for (let index = 2; key in names; index++) key = `${base}_${index}`
  const file = setDescriptionValue(entity, ['textures', key], reference)
  return file ? { file, key } : { error: 'The entity file has no room for the texture.' }
}

/** A short name for an animation or controller: `controller.animation.pig.walk` → `walk`. */
function shortName(id: string): string {
  return entityShortId(id.split('.').pop() || id) || 'animation'
}

/**
 * Name an animation or animation controller in the entity (a number when the
 * name is taken) and, for a controller, run it from `scripts.animate`.
 */
export function linkAnimationEdit(
  entity: Jsonc,
  id: string,
  options: { animate: boolean }
): { file: Jsonc; name: string } | { error: string } {
  const animations = descriptionValue(entity, ['animations'])
  const names = isObject(animations) ? animations : {}
  const existing = Object.entries(names).find(([, value]) => value === id)
  let file: Jsonc | null = entity
  let name = existing?.[0] ?? shortName(id)
  if (!existing) {
    for (let index = 2; name in names; index++) name = `${shortName(id)}_${index}`
    file = setDescriptionValue(file, ['animations', name], id)
  }
  if (file && options.animate) {
    const scripts = descriptionValue(file, ['scripts', 'animate'])
    const runs =
      Array.isArray(scripts) &&
      scripts.some(entry => entry === name || (isObject(entry) && name in entry))
    if (!runs) file = appendDescriptionItem(file, ['scripts', 'animate'], name)
  }
  return file ? { file, name } : { error: 'The entity file has no room for it.' }
}

/** Draw the entity with another render controller, after the ones it has. */
export function linkRenderControllerEdit(entity: Jsonc, id: string): Jsonc | null {
  const current = descriptionValue(entity, ['render_controllers'])
  const listed =
    Array.isArray(current) &&
    current.some(entry => entry === id || (isObject(entry) && id in entry))
  return listed ? entity : appendDescriptionItem(entity, ['render_controllers'], id)
}

export type NewPartKind = 'animation' | 'animationController' | 'renderController'

const COLLECTIONS: Record<
  NewPartKind,
  { key: string; folder: string; suffix: string; format: string }
> = {
  animation: { key: 'animations', folder: 'animations', suffix: 'animation', format: '1.8.0' },
  animationController: {
    key: 'animation_controllers',
    folder: 'animation_controllers',
    suffix: 'animation_controllers',
    format: '1.10.0'
  },
  renderController: {
    key: 'render_controllers',
    folder: 'render_controllers',
    suffix: 'render_controllers',
    format: '1.8.0'
  }
}

/** Where a new part of `kind` for the entity `short` goes. */
export function newPartPath(kind: NewPartKind, pack: string, short: string): string {
  const collection = COLLECTIONS[kind]
  return `${pack}/${collection.folder}/${short}.${collection.suffix}.json`
}

/** The identifier a new part of `kind` for the entity `short` starts from: `animation.pig.idle`. */
export function newPartBase(kind: NewPartKind, short: string): string {
  return kind === 'animation'
    ? `animation.${short}.idle`
    : kind === 'animationController'
      ? `controller.animation.${short}.main`
      : `controller.render.${short}`
}

/**
 * A new animation (an empty looping clip), animation controller (one
 * `default` state) or render controller (drawing the entity's defaults) for
 * an entity, in its own file for the kind (added to it when the file is
 * there), linked in the entity. `existing` is that file's text, or null.
 */
export function newPartPlan(
  kind: NewPartKind,
  entity: TemplateFile,
  pack: string,
  existing: string | null,
  taken: (id: string) => boolean = () => false
): (TemplateResult & { id: string; path: string; name: string | null }) | { error: string } {
  const source = new Jsonc(entity.text)
  const identifier = entityIdentifier(source)
  if (!identifier) return { error: 'Only client entities and attachables take this.' }
  const short = entityShortId(identifier)
  const collection = COLLECTIONS[kind]
  const path = newPartPath(kind, pack, short)
  const base = newPartBase(kind, short)
  const file = existing === null ? null : new Jsonc(existing)
  const inFile = file === null ? {} : jsoncNodeValue(file, `/${collection.key}`)
  if (file && !isObject(inFile)) return { error: `${path} has no ${collection.key} to add to.` }
  let id = base
  for (let index = 2; taken(id) || (isObject(inFile) && id in inFile); index++)
    id = `${base}_${index}`
  const value =
    kind === 'animation'
      ? { loop: true, animation_length: 1, bones: {} }
      : kind === 'animationController'
        ? { initial_state: 'default', states: { default: {} } }
        : ownRenderController()
  const created: TemplateFile[] = []
  const edited: { path: string; before: string; after: string }[] = []
  if (!file)
    created.push({
      path,
      text: json({ format_version: collection.format, [collection.key]: { [id]: value } })
    })
  else {
    const after = appendJsoncObjectProperty(file, childPointer('', collection.key), id, value)
    if (!after) return { error: `${path} has no room for ${id}.` }
    edited.push({ path, before: file.source, after: after.source })
  }
  let linkedEntity: Jsonc | null
  let name: string | null = null
  if (kind === 'renderController') linkedEntity = linkRenderControllerEdit(source, id)
  else {
    const linked = linkAnimationEdit(source, id, { animate: kind === 'animationController' })
    if ('error' in linked) return linked
    linkedEntity = linked.file
    name = linked.name
  }
  if (!linkedEntity) return { error: 'The entity file has no room for it.' }
  edited.push({ path: entity.path, before: entity.text, after: linkedEntity.source })
  return { created, edited, id, path, name }
}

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
