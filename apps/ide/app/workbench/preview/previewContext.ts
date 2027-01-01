import type { CapturedOperation } from '@salplabs/ide-core/workspace'
import type {
  BiomeTints,
  FeatureVisual,
  ModelAssets,
  ResolvedMaterial
} from '@salplabs/ide-runtime/protocol'
import type { RequestBlockTextures, WorldBlocks } from '@salplabs/ide-runtime/browser'
import type { Accessor } from '@solidjs/signals'
import type { AssetChangeListener, AssetRevision } from '@salplabs/asset-source'
import type { PreviewAssetStore } from './assetStore'
import type { TexturePaletteStore } from '~/workbench/creation/texturePalettes'
import type { DiscardedEdits } from '~/workbench/resources/discardedEdits'

/** Shared project services consumed by every preview/editor surface. */
export type PreviewContextBase = {
  /** Borrow the existing project activation; consumers add only resource/request identity. */
  captureOperation?: (ownsRequest?: () => boolean) => CapturedOperation
  revision?: Accessor<number>
  assetStore?: PreviewAssetStore
  subscribeAssetChanges?: (listener: AssetChangeListener) => () => void
  requestLightningCacheData: (params: {
    fileType: string
    path?: string
    cacheKey?: string
  }) => Promise<string[] | Record<string, string[]>>
  readBytes: (path: string) => Promise<Uint8Array>
  readText: (path: string) => Promise<string>
  listFiles?: () => Promise<string[]>
  parseJsonc: (text: string) => Promise<unknown>
  /**
   * What shows the feature `path` defines (model, block, sprite or
   * structure), resolved by the project or vanilla index; studios load from
   * it and `renderFeatureVisual` draws it.
   */
  requestFeatureVisual?: (path: string) => Promise<FeatureVisual>
  /**
   * The image each resource pack texture reference (`textures/blocks/stone`)
   * names, resolved by the layered index (buffer → project → vanilla); null
   * where none has one. Read the answers as given.
   */
  requestTextureFiles?: (references: string[]) => Promise<Array<string | null>>
  /**
   * Block texture tiles for a batch of texture references, resolved by the
   * layered index (buffer → project → vanilla) and decoded by the service.
   */
  requestBlockTextures?: RequestBlockTextures
  /**
   * The world block library (blocks, terrain atlas, block geometry,
   * inventory shapes) resolved by the layered index, with the project files
   * each entry came from.
   */
  requestWorldBlocks?: () => Promise<WorldBlocks>
  /**
   * The terrain atlas keys naming a texture and the block materials that
   * tint them by biome, resolved by the layered index (buffer → project →
   * vanilla).
   */
  requestBiomeTints?: (path: string) => Promise<BiomeTints>
  /**
   * The values a schema location allows, as the editor's completion offers
   * them (`bedrock/schema/general/reference/material.json`: vanilla's materials and the
   * project's). Rejects until the project's language session is indexed.
   */
  requestSchemaValues?: (reference: string) => Promise<string[]>
  /**
   * Every material vanilla and the project define, resolved through what they
   * inherit. Rejects until the project's language session is indexed.
   */
  requestMaterials?: () => Promise<ResolvedMaterial[]>
  /** The project's pack folders, so a project file can fall back to vanilla's at the same path. */
  packRoots?: () => Readonly<Record<string, string>>
}

/** The answer for a path the project index does not know. */
export function noModelAssets(): ModelAssets {
  return { seedIdentifiers: [], owners: [] }
}

/** The visual of a path no index knows. */
export function noFeatureVisual(): FeatureVisual {
  return { type: 'none' }
}

/** Project IO + LSP hooks used by preview/edit panels. */
export type ModelPreviewContext = PreviewContextBase & {
  /**
   * The language service's rename of the symbol at a position (0-based line,
   * UTF-16 character): every file it changes, with the text it expects there.
   * Rejects when the rename does not apply there.
   */
  requestRenamePlan?: (
    path: string,
    position: { line: number; character: number },
    newName: string
  ) => Promise<{ path: string; expectedSource: string | null; source: string }[]>
  /** Write a texture file (a brush stroke on the model). */
  writeBytes?: (path: string, bytes: Uint8Array) => Promise<void>
  indexReady?: Accessor<boolean>
  indexError?: Accessor<string | null>
  requestFeatureGroup?: (path: string) => Promise<{ seedIdentifier?: string | null }>
  /** Model owners of a path and the geometries, textures and animations each binds. */
  requestModelAssets: (path: string) => Promise<ModelAssets>
  requestLightningFind: (params: {
    fileType: string
    cacheKey: string
    matches: string[]
    fetchAll?: boolean
  }) => Promise<string[]>
  requestLightningFindMultiple: (params: {
    fileTypes: string[]
    cacheKey: string
    matches: string[]
    fetchAll?: boolean
  }) => Promise<string[]>
  /** Save a project file the preview owns, such as Play dock scenarios. */
  writeText?: (path: string, text: string) => Promise<void>
  /**
   * Read the project's own file (an unsaved buffer first), rejecting when the
   * project has none even where vanilla has one: for edits and existence checks.
   */
  readProjectText?: (path: string) => Promise<string>
  readProjectBytes?: (path: string) => Promise<Uint8Array>
  /**
   * Delete a file the studio created, to undo that. Fails if the file has unsaved edits that aren't
   * in `discarded`.
   */
  removeFile?: (path: string, discarded?: DiscardedEdits) => Promise<void>
  /** Wait until the project index has read every unsaved edit made so far. */
  settleEdits?: () => Promise<void>
  /** The project's namespace (`demo` in `demo:pig`), for new identifiers. */
  projectNamespace?: () => string | null
}

/** Project IO + LSP hooks used by the particle preview panel. */
export type ParticlePreviewContext = PreviewContextBase & {
  /** Who uses the effect and what those entities look like, answered by the project index. */
  entities?: Pick<
    ModelPreviewContext,
    'requestLightningFind' | 'requestLightningFindMultiple' | 'requestModelAssets'
  >
  /** The project's namespace (`demo` in `demo:smoke`), for new identifiers. */
  projectNamespace?: () => string | null
  /** Files of the chosen vanilla release below a pack folder, readable through `readText`. */
  listVanilla?: (folder: string) => Promise<string[]>
  assetRevision?: AssetRevision
  /** Persist generated editor assets into the active project. */
  writeBytes?: (path: string, bytes: Uint8Array) => Promise<void>
  /** Save a project file the preview owns, such as saved scenarios. */
  writeText?: (path: string, text: string) => Promise<void>
}

/** Read/write PNG bytes for image preview tabs. */
export type ImageEditContext = {
  revision?: Accessor<number>
  /** The project's namespace from its config. */
  projectNamespace?: () => string | null
  /** Whether the project index has finished its first scan. */
  indexReady?: Accessor<boolean>
  /** Why the project index cannot answer, if it cannot. */
  indexError?: Accessor<string | null>
  readBytes: (path: string) => Promise<Uint8Array>
  paletteStore?: TexturePaletteStore
  readText?: (path: string) => Promise<string>
  parseJsonc?: (source: string) => unknown | Promise<unknown>
  parseTextureSet?: (source: string) => unknown | Promise<unknown>
  assetStore?: PreviewAssetStore
  listFiles?: () => Promise<string[]> | string[]
  subscribeAssetChanges?: (listener: AssetChangeListener) => () => void
  /**
   * Block texture tiles for a batch of texture references, resolved by the
   * layered index (buffer → project → vanilla) and decoded by the service.
   */
  requestBlockTextures?: RequestBlockTextures
  /**
   * The terrain atlas keys naming a texture and the block materials that
   * tint them by biome, resolved by the layered index (buffer → project →
   * vanilla).
   */
  requestBiomeTints?: (path: string) => Promise<BiomeTints>
  /**
   * The layered index's world block library (project packs over the
   * release). Structures and worlds read their block textures from it.
   */
  requestWorldBlocks?: () => Promise<WorldBlocks>
  /** The entities, attachables and blocks that draw a texture, and their geometries. */
  requestModelAssets?: (path: string) => Promise<ModelAssets>
  requestLightningFind?: (params: {
    fileType: string
    cacheKey: string
    matches: string[]
    fetchAll?: boolean
  }) => Promise<string[]>
}
