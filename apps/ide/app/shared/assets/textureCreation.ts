import {
  entryName,
  joinProjectPath,
  normalizeProjectPath,
  parentProjectPath
} from '@salplabs/ide-runtime/browser'
import { normalizeDocumentPath } from '~/workbench/editor/documentIdentity'
import { Jsonc, appendJsoncObjectProperty } from '@salplabs/json-source'
import { encodeImageBytes } from '~/shared/image/imageCodec'
import { makeImageData } from '@salplabs/asset-source/imageData'

export const TEXTURE_EXTENSIONS = ['png', 'jpg', 'jpeg', 'tga'] as const
export type TextureExtension = (typeof TEXTURE_EXTENSIONS)[number]
export type TextureCreateMode = 'normal' | 'item' | 'block'

type TextureCreateTarget = {
  mode: TextureCreateMode
  directory: string
  resourceRoot: string
}

/** What the create dialog opens with: a target, and the file name when one was already typed. */
export type TextureCreateDraft = TextureCreateTarget & {
  name?: string
  extension?: TextureExtension
}

export type TextureCreateInput = {
  target: TextureCreateTarget
  /** Destination directory. Normal mode may edit this independently. */
  directory?: string
  name: string
  width: number
  height: number
  extension: TextureExtension
  linkJson: boolean
  animated: boolean
  frameCount: number
  ticksPerFrame: number
  textureSet?: boolean
  textureSetMaps?: Partial<{
    normal: boolean
    heightmap: boolean
    metalnessEmissiveRoughness: boolean
    metalnessEmissiveRoughnessSubsurface: boolean
    /** Workbench schema fields retained for existing callers and old packs. */
    metalness: boolean
    emissive: boolean
    roughness: boolean
  }>
}

export type ExistingTextureSetMapSelection = {
  normal: boolean
  heightmap: boolean
  mer: boolean
  mers: boolean
}

export type NormalizedTextureCreateInput = Omit<TextureCreateInput, 'target' | 'directory'> & {
  target: TextureCreateTarget
  directory: string
  stem: string
  texturePath: string
  textureReference: string
  atlasKey: string | null
  atlasPath: string | null
  flipbookPath: string | null
  outputWidth: number
  outputHeight: number
  textureSetPath: string | null
  textureSetMapPaths: Record<string, string>
}

export type ParseJsonc = (source: string) => unknown | Promise<unknown>

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function normalizedPackRoot(root: string | undefined, fallback: string): string {
  return normalizeProjectPath(root || fallback)
}

function relativeToRoot(path: string, root: string): string | null {
  const normalizedPath = normalizeProjectPath(path)
  const normalizedRoot = normalizeProjectPath(root)
  if (!normalizedRoot) return normalizedPath
  if (normalizedPath === normalizedRoot) return ''
  if (normalizedPath.startsWith(`${normalizedRoot}/`)) {
    return normalizedPath.slice(normalizedRoot.length + 1)
  }
  return null
}

/** Infer the creation mode from a project-relative Explorer directory. */
export function textureCreateTargetForDirectory(
  directory: string,
  packRoots: Record<string, string> = {}
): TextureCreateTarget {
  const resourceRoot = normalizedPackRoot(packRoots.resourcePack, 'RP')
  const normalizedDirectory = normalizeProjectPath(directory)
  const relative = relativeToRoot(normalizedDirectory, resourceRoot)
  const segments = relative?.split('/').filter(Boolean) ?? []
  let mode: TextureCreateMode = 'normal'
  if (segments[0] === 'textures') {
    const category = segments.slice(1).find(segment => segment === 'items' || segment === 'blocks')
    if (category === 'items') mode = 'item'
    if (category === 'blocks') mode = 'block'
  }
  return {
    mode,
    directory: normalizedDirectory,
    resourceRoot
  }
}

export function textureCreateTargetForPath(
  path: string,
  kind: 'file' | 'directory',
  packRoots: Record<string, string> = {}
): TextureCreateTarget {
  const directory = kind === 'directory' ? path : parentProjectPath(path)
  return textureCreateTargetForDirectory(directory, packRoots)
}

/** Split `stone.png` into its stem and texture extension; null for any other file. */
export function splitTextureFileName(
  name: string
): { stem: string; extension: TextureExtension } | null {
  const dot = name.lastIndexOf('.')
  const extension = TEXTURE_EXTENSIONS.find(value => value === name.slice(dot + 1).toLowerCase())
  return dot >= 0 && extension ? { stem: name.slice(0, dot), extension } : null
}

/** Where a texture goes, whose name may be typed as a path below `directory`. */
export function textureCreateLocation(
  directory: string,
  typedName: string,
  resourceRoot: string
): Pick<TextureCreateInput, 'target' | 'directory' | 'name'> {
  const typed = normalizeDocumentPath(typedName.trim())
  const slash = typed.lastIndexOf('/')
  const folder = slash < 0 ? directory : joinProjectPath(directory, typed.slice(0, slash))
  const target = textureCreateTargetForDirectory(folder, { resourcePack: resourceRoot })
  return { target, directory: target.directory, name: typed.slice(slash + 1) }
}

function normalizeStem(rawName: string): string {
  const trimmed = normalizeDocumentPath(rawName.trim())
  if (!trimmed) {
    throw new Error('Texture name is required.')
  }
  if (trimmed === '.' || trimmed === '..' || trimmed.includes('/')) {
    throw new Error('Texture name must be a single project-safe filename.')
  }
  // Only a texture extension is dropped, so `stone.v2` keeps its whole name.
  const stem = splitTextureFileName(trimmed)?.stem || trimmed
  if (
    !stem ||
    stem === '.' ||
    stem === '..' ||
    [...stem].some(character => character.charCodeAt(0) < 32)
  ) {
    throw new Error('Texture name must be a single project-safe filename.')
  }
  return stem
}

export function textureReferenceForPath(texturePath: string, resourceRoot: string): string {
  const relative = relativeToRoot(texturePath, resourceRoot)
  if (relative == null) {
    throw new Error(`Texture must be inside the configured resource pack: ${texturePath}`)
  }
  if (relative !== 'textures' && !relative.startsWith('textures/')) {
    throw new Error(
      'Linked Item and Block textures must be inside the resource pack textures folder.'
    )
  }
  return relative.replace(/\.(?:png|jpg|jpeg|tga)$/i, '')
}

function textureAtlasKeyForStem(stem: string, namespace?: string | null): string {
  const value = namespace?.trim()
  return value ? `${value}_${stem}` : stem
}

function textureAtlasPath(target: TextureCreateTarget): string {
  return joinProjectPath(
    target.resourceRoot,
    'textures',
    target.mode === 'item' ? 'item_texture.json' : 'terrain_texture.json'
  )
}

export function flipbookTexturePath(target: TextureCreateTarget): string {
  return joinProjectPath(target.resourceRoot, 'textures', 'flipbook_textures.json')
}

export function normalizeTextureCreateInput(
  input: TextureCreateInput,
  namespace?: string | null
): NormalizedTextureCreateInput {
  const target = {
    ...input.target,
    directory: normalizeProjectPath(input.target.directory),
    resourceRoot: normalizedPackRoot(input.target.resourceRoot, 'RP')
  }
  const directory = normalizeProjectPath(input.directory ?? target.directory)
  const stem = normalizeStem(input.name)
  if (!TEXTURE_EXTENSIONS.includes(input.extension)) {
    throw new Error(`Unsupported texture extension: .${input.extension}`)
  }
  const width = Math.floor(Number(input.width))
  const height = Math.floor(Number(input.height))
  const frameCount = Math.floor(Number(input.frameCount))
  const ticksPerFrame = Math.floor(Number(input.ticksPerFrame))
  if (!Number.isFinite(width) || width < 1 || !Number.isFinite(height) || height < 1) {
    throw new Error('Texture dimensions must be positive whole numbers.')
  }
  if (input.animated && target.mode !== 'block') {
    throw new Error('Flipbook animation is only supported for Block textures.')
  }
  if (input.animated && !input.linkJson) {
    throw new Error('Enable JSON linking to create a flipbook animation.')
  }
  if (input.animated && width !== height) {
    throw new Error('Bedrock flipbook frames must be square.')
  }
  if (input.animated && (!Number.isFinite(frameCount) || frameCount < 1)) {
    throw new Error('Animated textures need at least one frame.')
  }
  if (input.animated && (!Number.isFinite(ticksPerFrame) || ticksPerFrame < 1)) {
    throw new Error('Ticks per frame must be a positive whole number.')
  }
  const texturePath = joinProjectPath(directory, `${stem}.${input.extension}`)
  const textureSetPath = input.textureSet
    ? joinProjectPath(directory, `${stem}.texture_set.json`)
    : null
  const textureSetMapPaths: Record<string, string> = {}
  if (input.textureSet) {
    const mapFlags = input.textureSetMaps ?? {}
    if (mapFlags.normal && mapFlags.heightmap) {
      throw new Error('Texture sets can use either a normal map or a heightmap, not both.')
    }
    const useWorkbenchScalarMaps = ['metalness', 'emissive', 'roughness'].some(name =>
      Object.prototype.hasOwnProperty.call(mapFlags, name)
    )
    const useMer = mapFlags.metalnessEmissiveRoughness === true
    const useMers = mapFlags.metalnessEmissiveRoughnessSubsurface === true
    if (!useWorkbenchScalarMaps && useMer && useMers) {
      throw new Error('Texture sets can use either MER or MERS, not both.')
    }
    const maps = useWorkbenchScalarMaps
      ? [
          { field: 'normal', suffix: 'normal', enabled: mapFlags.normal ?? true },
          { field: 'heightmap', suffix: 'heightmap', enabled: mapFlags.heightmap ?? false },
          { field: 'metalness', suffix: 'metalness', enabled: mapFlags.metalness ?? true },
          { field: 'emissive', suffix: 'emissive', enabled: mapFlags.emissive ?? true },
          { field: 'roughness', suffix: 'roughness', enabled: mapFlags.roughness ?? true }
        ]
      : [
          { field: 'normal', suffix: 'normal', enabled: mapFlags.normal ?? true },
          { field: 'heightmap', suffix: 'heightmap', enabled: mapFlags.heightmap ?? false },
          {
            field: 'metalness_emissive_roughness',
            suffix: 'mer',
            enabled: useMers ? false : (mapFlags.metalnessEmissiveRoughness ?? true)
          },
          {
            field: 'metalness_emissive_roughness_subsurface',
            suffix: 'mers',
            enabled: useMer ? false : (mapFlags.metalnessEmissiveRoughnessSubsurface ?? false)
          }
        ]
    for (const map of maps) {
      if (map.enabled)
        textureSetMapPaths[map.field] = joinProjectPath(directory, `${stem}_${map.suffix}.tga`)
    }
  }
  const atlasEnabled = input.linkJson && (target.mode === 'item' || target.mode === 'block')
  const textureReference =
    atlasEnabled || input.textureSet
      ? textureReferenceForPath(texturePath, target.resourceRoot)
      : ''
  if ((atlasEnabled || input.textureSet) && !textureReference) {
    throw new Error('Linked textures must be inside the configured resource pack textures folder.')
  }
  return {
    ...input,
    target,
    directory,
    stem,
    width,
    height,
    frameCount,
    ticksPerFrame,
    texturePath,
    textureReference,
    atlasKey: atlasEnabled ? textureAtlasKeyForStem(stem, namespace) : null,
    atlasPath: atlasEnabled ? textureAtlasPath(target) : null,
    flipbookPath: input.animated ? flipbookTexturePath(target) : null,
    outputWidth: width,
    outputHeight: input.animated ? height * frameCount : height,
    textureSetPath,
    textureSetMapPaths
  }
}

/** Modern Bedrock texture-set source using extensionless terrain references. */
export function createTextureSetSource(input: NormalizedTextureCreateInput): string {
  if (!input.textureSetPath) throw new Error('Texture-set output was not enabled.')
  const sameFolderReference = (path: string): string => {
    const filename = entryName(path)
    return filename.replace(/\.(?:png|jpe?g|tga)$/i, '')
  }
  const layers: Record<string, string> = { color: sameFolderReference(input.texturePath) }
  for (const [name, mapPath] of Object.entries(input.textureSetMapPaths)) {
    layers[name] = sameFolderReference(mapPath)
  }
  return `${JSON.stringify(
    {
      format_version: '1.21.30',
      'minecraft:texture_set': layers
    },
    null,
    2
  )}\n`
}

export function textureSetPathsForExistingTexture(
  texturePath: string,
  maps: ExistingTextureSetMapSelection
): { textureSetPath: string; mapPaths: Record<string, string> } {
  const normalized = normalizeProjectPath(texturePath)
  const stemPath = normalized.replace(/\.[^./]+$/, '')
  const mapPaths: Record<string, string> = {}
  if (maps.normal) mapPaths.normal = `${stemPath}_normal.tga`
  if (maps.heightmap) mapPaths.heightmap = `${stemPath}_heightmap.tga`
  if (maps.mer) mapPaths.metalness_emissive_roughness = `${stemPath}_mer.tga`
  if (maps.mers) mapPaths.metalness_emissive_roughness_subsurface = `${stemPath}_mers.tga`
  return {
    textureSetPath: `${stemPath}.texture_set.json`,
    mapPaths
  }
}

export function createTextureSetSourceForExistingTexture(
  texturePath: string,
  mapPaths: Record<string, string>
): string {
  const reference = (path: string): string => {
    const filename = entryName(path)
    return filename.replace(/\.(?:png|jpe?g|tga|webp)$/i, '')
  }
  const layers: Record<string, string> = { color: reference(texturePath) }
  for (const [name, mapPath] of Object.entries(mapPaths)) layers[name] = reference(mapPath)
  return `${JSON.stringify(
    {
      format_version: '1.21.30',
      'minecraft:texture_set': layers
    },
    null,
    2
  )}\n`
}

function blankImageData(
  width: number,
  height: number,
  fill: [number, number, number, number] = [0, 0, 0, 0]
): ImageData {
  const data = new Uint8ClampedArray(width * height * 4)
  for (let index = 0; index < width * height; index++) {
    data[index * 4] = fill[0]
    data[index * 4 + 1] = fill[1]
    data[index * 4 + 2] = fill[2]
    data[index * 4 + 3] = fill[3]
  }
  return makeImageData(width, height, data)
}

export async function createBlankTextureBytes(
  texturePath: string,
  width: number,
  height: number
): Promise<Uint8Array> {
  return encodeImageBytes(texturePath, blankImageData(width, height))
}

/** Create a linked PBR map with a neutral Bedrock default. */
export async function createBlankTextureSetMapBytes(
  mapName: string,
  texturePath: string,
  width: number,
  height: number
): Promise<Uint8Array> {
  const fill: [number, number, number, number] =
    mapName === 'normal'
      ? [128, 128, 255, 255]
      : mapName === 'heightmap'
        ? [127, 127, 127, 255]
        : mapName === 'metalness_emissive_roughness_subsurface'
          ? [0, 0, 255, 0]
          : mapName === 'metalness_emissive_roughness'
            ? [0, 0, 255, 255]
            : mapName === 'roughness'
              ? [255, 255, 255, 255]
              : [0, 0, 0, 255]
  return encodeImageBytes(texturePath, blankImageData(width, height, fill))
}

export function createAtlasSource(mode: 'item' | 'block', resourcePackName: string): string {
  const document =
    mode === 'item'
      ? {
          resource_pack_name: resourcePackName,
          texture_name: 'atlas.items',
          texture_data: {}
        }
      : {
          resource_pack_name: resourcePackName,
          texture_name: 'atlas.terrain',
          num_mip_levels: 4,
          padding: 8,
          texture_data: {}
        }
  return `${JSON.stringify(document, null, 2)}\n`
}

export async function appendAtlasTextureSource(
  source: string | null,
  mode: 'item' | 'block',
  key: string,
  textureReference: string,
  resourcePackName: string,
  parseJsonc: ParseJsonc
): Promise<string> {
  if (source == null) {
    const document = JSON.parse(createAtlasSource(mode, resourcePackName)) as Record<
      string,
      unknown
    >
    ;(document.texture_data as Record<string, unknown>)[key] = { textures: textureReference }
    return `${JSON.stringify(document, null, 2)}\n`
  }
  const parsed = await parseJsonc(source)
  if (!isRecord(parsed)) throw new Error('Texture atlas JSON must contain an object.')
  const textureData = parsed.texture_data
  if (textureData !== undefined && !isRecord(textureData)) {
    throw new Error('Texture atlas texture_data must be an object.')
  }
  if (isRecord(textureData) && Object.prototype.hasOwnProperty.call(textureData, key)) {
    throw new Error(`Texture atlas entry already exists: ${key}`)
  }

  let result = new Jsonc(source)
  if (textureData === undefined) {
    result =
      appendJsoncObjectProperty(result, '', 'texture_data', {}) ??
      (() => {
        throw new Error('Could not add texture_data to the atlas JSON.')
      })()
  }
  return (
    appendJsoncObjectProperty(result, '/texture_data', key, { textures: textureReference }) ??
    (() => {
      throw new Error('Could not add the texture atlas entry.')
    })()
  ).source
}
