/** Lightning-cache and translation queries (bridge PackIndexer find / getCacheDataFor). */

import type {
  BiomeTints,
  ResolvedMaterial,
  TextureOverlay,
  TranslationEntry,
  TranslationFile,
  VanillaVersion
} from '@salplabs/protocol'
import { runLanguageQuery, type LanguageQueryConnection } from './languageQueries'
import { worldBlocksFromWire, type WorldBlocks } from './worldBlockLibraryColumns'

export type LightningFindParams = {
  /** The vanilla release layered under the project (project files win). */
  vanilla?: VanillaVersion | null
  fileType: string
  cacheKey: string
  matches: string[]
  fetchAll?: boolean
}

export type LightningFindMultipleParams = {
  /** The vanilla release layered under the project (project files win). */
  vanilla?: VanillaVersion | null
  fileTypes: string[]
  cacheKey: string
  matches: string[]
  fetchAll?: boolean
}

export type LightningCacheDataParams = {
  /** The vanilla release layered under the project (project files win). */
  vanilla?: VanillaVersion | null
  fileType: string
  path?: string
  cacheKey?: string
}

export type TranslationLookupParams = {
  key: string
}

export type TranslationLookupEntry = TranslationEntry

export type TranslationLookupResult = {
  key: string
  entries: TranslationLookupEntry[]
}

export type TranslationFilesResult = {
  files: TranslationFile[]
}

/** Paths whose lightning-cache values intersect `matches` (bridge `find`). */
export function requestLightningFind(
  connection: LanguageQueryConnection,
  params: LightningFindParams
): Promise<string[]> {
  return requestLightningFindMultiple(connection, { ...params, fileTypes: [params.fileType] })
}

/** Find across multiple file types (bridge `findMultiple`). */
export async function requestLightningFindMultiple(
  connection: LanguageQueryConnection,
  params: LightningFindMultipleParams
): Promise<string[]> {
  const result = await runLanguageQuery(
    connection,
    {
      type: 'lightningFind',
      fileTypes: params.fileTypes,
      cacheKey: params.cacheKey,
      matches: params.matches,
      fetchAll: params.fetchAll ?? false,
      vanilla: params.vanilla ?? null
    },
    'paths'
  )
  return result.paths
}

/**
 * The image each resource pack texture reference (`textures/blocks/stone`)
 * names, layered buffer → project → vanilla by the index
 * (`Layers::texture_file`); null where no layer has one. Answer paths are
 * final: read them as given.
 */
export async function requestTextureFiles(
  connection: LanguageQueryConnection,
  references: string[],
  vanilla: VanillaVersion | null = null
): Promise<Array<string | null>> {
  if (!references.length) return []
  const result = await runLanguageQuery(
    connection,
    { type: 'textureFiles', references, vanilla },
    'textureFiles'
  )
  return result.paths
}

/** Tile index of a reference without a decodable image. */
export const MISSING_BLOCK_TEXTURE = 0xffffffff
/** Color of a tile the service does not decode (JPEG, WebP): the client decodes `files[tile]`. */
export const UNDECODED_BLOCK_TEXTURE = 0xfffffffe

/** One batch of texture references a block renderer decodes at once. */
export type BlockTextureBatch = {
  /** References whose first animation frame (top square) fills a tile. */
  frames: string[]
  /** References whose whole image fills a tile (model sheets). */
  sheets: string[]
  /** Tile edge in texels. */
  tile: number
}

/** A batch decoded over a project's layers (with its unsaved images) or the release alone. */
export type RequestBlockTextures = (batch: BlockTextureBatch) => Promise<BlockTextureTiles>

export type BlockTextureRequest = BlockTextureBatch & {
  /** Unsaved image buffers, read before the files at their paths. */
  overlays?: TextureOverlay[]
  /** The vanilla release layered under the project. */
  vanilla?: VanillaVersion | null
}

/** One decoded batch of block texture tiles, ready to copy into a texture array. */
export type BlockTextureTiles = {
  tile: number
  /** The answer path each tile was decoded from. */
  files: string[]
  /** Tile per requested reference (`frames`, then `sheets`), or {@link MISSING_BLOCK_TEXTURE}. */
  indices: Uint32Array
  /** Average opaque color (`0xRRGGBB`) per tile, before biome tint, or {@link UNDECODED_BLOCK_TEXTURE}. */
  colors: Uint32Array
  /** `tile × tile × 4` RGBA bytes per tile, top row first. */
  pixels: Uint8Array
}

/** A little-endian `u32` column; a view when aligned, else one copy. */
function u32Column(bytes: Uint8Array): Uint32Array {
  return bytes.byteOffset % 4 === 0
    ? new Uint32Array(bytes.buffer, bytes.byteOffset, bytes.byteLength >>> 2)
    : new Uint32Array(bytes.slice().buffer)
}

/**
 * Texture references resolved by the layered index (`Layers::texture_file`,
 * buffer → project → vanilla), read and decoded by the service into one
 * array of square RGBA tiles. One request covers a whole batch of faces;
 * references naming the same image share a tile.
 */
export async function requestBlockTextures(
  connection: LanguageQueryConnection,
  request: BlockTextureRequest
): Promise<BlockTextureTiles> {
  const result = await runLanguageQuery(
    connection,
    {
      type: 'blockTextures',
      frames: request.frames,
      sheets: request.sheets,
      tile: request.tile,
      overlays: request.overlays ?? [],
      vanilla: request.vanilla ?? null
    },
    'blockTextures'
  )
  const { textures } = result
  return {
    tile: textures.tile,
    files: textures.files,
    indices: u32Column(textures.indices),
    colors: u32Column(textures.colors),
    pixels: textures.pixels
  }
}

/**
 * The world block library (blocks, terrain atlas, block geometry, inventory
 * shapes) resolved by the index, layered buffer → project → vanilla
 * (`Layers::world_blocks`), with the project files each entry came from.
 * Texture paths in it are references; `requestTextureFiles` names their images.
 */
export async function requestWorldBlocks(
  connection: LanguageQueryConnection,
  vanilla: VanillaVersion | null = null
): Promise<WorldBlocks> {
  const result = await runLanguageQuery(connection, { type: 'worldBlocks', vanilla }, 'worldBlocks')
  return worldBlocksFromWire(result.blocks)
}

/**
 * The terrain atlas keys whose textures name the image at `path` and the
 * block materials that tint them by biome, resolved by the index layered
 * buffer → project → vanilla (`Layers::biome_tints`). Answer paths are
 * final: read them as given.
 */
export async function requestBiomeTints(
  connection: LanguageQueryConnection,
  path: string,
  vanilla: VanillaVersion | null = null
): Promise<BiomeTints> {
  const result = await runLanguageQuery(
    connection,
    { type: 'biomeTints', path, vanilla },
    'biomeTints'
  )
  return result.tints
}

/**
 * Aggregate lightning-cache data for a file type (bridge `getCacheDataFor`).
 * With `cacheKey`, returns `string[]`; otherwise `Record<string, string[]>`.
 */
export function requestLightningCacheData(
  connection: LanguageQueryConnection,
  params: LightningCacheDataParams & { cacheKey: string }
): Promise<string[]>
export function requestLightningCacheData(
  connection: LanguageQueryConnection,
  params: LightningCacheDataParams & { cacheKey?: undefined }
): Promise<Record<string, string[]>>
export function requestLightningCacheData(
  connection: LanguageQueryConnection,
  params: LightningCacheDataParams
): Promise<string[] | Record<string, string[]>>
export async function requestLightningCacheData(
  connection: LanguageQueryConnection,
  params: LightningCacheDataParams
): Promise<string[] | Record<string, string[]>> {
  const query = {
    type: 'lightningCacheData',
    fileType: params.fileType,
    path: params.path ?? null,
    cacheKey: params.cacheKey ?? null,
    vanilla: params.vanilla ?? null
  } as const
  if (params.cacheKey) {
    return (await runLanguageQuery(connection, query, 'cacheValues')).values
  }
  return (await runLanguageQuery(connection, query, 'cacheData')).data
}

/**
 * The values a schema location allows, as completion offers them there: its
 * enums and vanilla catalogs, and what the project index declares for its
 * references (`bedrock/schema/general/reference/material.json`). Sorted, each once.
 */
export async function requestSchemaValues(
  connection: LanguageQueryConnection,
  reference: string
): Promise<string[]> {
  return (await runLanguageQuery(connection, { type: 'schemaValues', reference }, 'schemaValues'))
    .values
}

/**
 * Every material vanilla and the project's `.material` files define, with
 * inheritance, merging and list operations applied.
 */
export async function requestMaterials(
  connection: LanguageQueryConnection
): Promise<ResolvedMaterial[]> {
  return (await runLanguageQuery(connection, { type: 'materials' }, 'materials')).materials
}

/** List all indexed language files, including files without entries. */
export async function requestTranslationFiles(
  connection: LanguageQueryConnection
): Promise<TranslationFilesResult> {
  const result = await runLanguageQuery(
    connection,
    { type: 'translationFiles' },
    'translationFiles'
  )
  return { files: result.files }
}

/** Look up every locale value for a translation key in the indexed project. */
export async function requestTranslationLookup(
  connection: LanguageQueryConnection,
  params: TranslationLookupParams
): Promise<TranslationLookupResult> {
  const result = await runLanguageQuery(
    connection,
    { type: 'translationLookup', key: params.key },
    'translationLookup'
  )
  return { key: result.key, entries: result.entries }
}
