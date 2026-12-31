/**
 * Create Feature thumbnails for blocks through the voxel studio's model icon
 * renderer: vanilla shapes (stairs, slabs, fences), custom geometry and plain
 * blocks alike, so every block is lit and framed the same way.
 */
import { isFlatIcon, renderBlockIcon } from '~/features/voxel-studio/engine/blockIcons'
import { createBlockModelIconRenderer } from '~/features/voxel-studio/engine/blockModelIcons'
import type { BlockModelDefinition } from '~/features/voxel-studio/engine/blockModels'
import {
  createBlockTextureStore,
  type BlockTextureStore
} from '~/features/voxel-studio/engine/blockTextures'
import type { Face, StudioBlock } from '~/features/voxel-studio/engine/studioTypes'
import {
  builtinBlockGeometry,
  loadVanillaModelCatalog
} from '~/features/shared/vanillaModelCatalog'
import { loadWorldBlockLibrary, type WorldBlocks } from '~/features/shared/worldBlocks'
import { DEFAULT_BLOCK_VERSION } from '~/utils/blockVersion'

/** Reads a block icon draws through (layered). */
export type BlockIconContext = {
  vanillaVersion?: import('@salplabs/ide-runtime/protocol').VanillaVersion
  /** Layered reads, for images the service leaves to the client (JPEG, WebP). */
  readBytes?: (path: string) => Promise<Uint8Array>
  /** Block texture tiles for a batch of references, decoded by the service; the same path worlds draw with. */
  requestBlockTextures?: import('@salplabs/ide-runtime/browser').RequestBlockTextures
  /** The layered index's block library; without it, the release's alone. */
  requestWorldBlocks?: () => Promise<WorldBlocks>
}

type IconRenderer = {
  store: BlockTextureStore
  models: ReturnType<typeof createBlockModelIconRenderer>
  blocks: WorldBlocks
}

/**
 * What one block's icon came from, so a thumbnail is dropped only when one
 * of these changes, never for an edit to another block.
 */
export type BlockIconSources = {
  /** Project block, terrain and geometry files declaring the block, its terrain keys or geometry. */
  files: string[]
  /** Texture references its faces or model materials name (`textures/blocks/stone`). */
  textures: string[]
  /** Terrain atlas keys its faces name. */
  terrainKeys: string[]
  /** Its geometry identifier, when a model draws it. */
  geometry: string | null
}

export type BlockIcon = { png: Uint8Array | null; sources: BlockIconSources }

/**
 * One renderer per context. Callers give one context per index revision
 * (`featureThumbnailDrawers`), so the library loads again after edits.
 */
const caches = new WeakMap<BlockIconContext, Promise<IconRenderer>>()
const FACES: readonly Face[] = ['up', 'down', 'north', 'south', 'east', 'west']

function iconCache(context: BlockIconContext): Promise<IconRenderer> {
  let cache = caches.get(context)
  if (!cache) {
    cache = Promise.all([loadWorldBlockLibrary(context), loadVanillaModelCatalog()]).then(
      ([blocks]) => {
        const store = createBlockTextureStore({
          context: () => context,
          library: () => blocks.library,
          libraryReady: () => Promise.resolve()
        })
        return { store, models: createBlockModelIconRenderer(store), blocks }
      }
    )
    caches.set(context, cache)
    cache.catch(() => caches.delete(context))
  }
  return cache
}

async function dataUrlBytes(url: string): Promise<Uint8Array> {
  return new Uint8Array(await (await fetch(url)).arrayBuffer())
}

/** A block's icon as PNG bytes (null when it has no textures), with what it came from. */
export async function renderFeatureBlockIcon(input: {
  identifier: string
  context: BlockIconContext
  size: number
}): Promise<BlockIcon> {
  const renderer = await iconCache(input.context)
  const { store, models } = renderer
  const block: StudioBlock = { name: input.identifier, states: {}, version: DEFAULT_BLOCK_VERSION }
  const definition = (await store.model(block, true)) ?? fullBlock(store, block)
  // Every block renders through the model renderer; plants without a model
  // keep their flat inventory sprite, as in the game.
  const url = definition
    ? await models.render(block, definition, input.size)
    : await renderBlockIcon(store, block, input.size, models)
  return {
    png: url ? await dataUrlBytes(url) : null,
    sources: iconSources(renderer, block, definition)
  }
}

function iconSources(
  renderer: IconRenderer,
  block: StudioBlock,
  model: BlockModelDefinition | null
): BlockIconSources {
  const { store } = renderer
  const { library, files } = renderer.blocks
  const defined = library.blocks[block.name]
  const terrainKeys = [
    ...new Set(
      [defined?.texture, ...Object.values(defined?.faceTextures ?? {})].filter(
        (key): key is string => !!key
      )
    )
  ]
  const textures = model
    ? Object.values(model.materials).map(material => store.modelTexturePath(material.texture))
    : FACES.map(face => store.texturePath(block, face))
  const geometry = model?.geometry.description?.identifier ?? null
  return {
    files: [
      ...new Set([
        ...(files.blocks[block.name] ?? []),
        ...terrainKeys.flatMap(key => files.terrain[key] ?? []),
        ...(geometry ? (files.geometries[geometry] ?? []) : [])
      ])
    ],
    textures: [...new Set(textures.filter((path): path is string => !!path))],
    terrainKeys,
    geometry
  }
}

/** A plain block as the built-in full block geometry with its face textures. */
function fullBlock(store: BlockTextureStore, block: StudioBlock): BlockModelDefinition | null {
  if (isFlatIcon(block.name)) return null
  const geometry = builtinBlockGeometry('minecraft:geometry.full_block')
  if (!geometry) return null
  const materials: BlockModelDefinition['materials'] = {}
  for (const face of FACES) {
    const texture = store.texturePath(block, face)
    // Alpha test keeps glass and leaves see-through; opaque blocks look the same.
    if (texture) materials[face] = { texture, firstFrame: true, renderMethod: 'alpha_test' }
  }
  return Object.keys(materials).length ? { geometry, materials } : null
}
