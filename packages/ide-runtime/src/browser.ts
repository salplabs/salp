/**
 * Browser host entry: one typed service transport over WASM `dispatch`,
 * plus browser-only helpers (FSA hub, workers) that remain outside the result.
 *
 * Prefer `@salplabs/ide-runtime/browser/hub` and `…/browser/shell` on the IDE
 * Library cold path; this barrel re-exports those plus deep session/LSP/WASM APIs.
 */
export {
  createBrowserServiceClient,
  createBrowserServiceTransport,
  createMemoryServiceTransport,
  setBrowserServiceDispatch,
  type BrowserDispatchFn,
  type BrowserServiceTransportOptions
} from './browserServiceTransport'
export {
  createBrowserServiceClientFromModule,
  installBrowserServiceDispatch,
  registerBrowserProjectRoot,
  browserServiceClient,
  type WasmServiceModule
} from './browserWasmService'
export {
  createServiceClient,
  type ServiceClient,
  type ServiceTransport,
  type ResponseFor
} from './serviceClient'
export { PROTOCOL_VERSION, type Request, type Response } from '@salplabs/protocol'
export {
  FACING_DIRECTIONS,
  facingCode,
  isOrientedStateValue,
  transformBlockStates,
  type BlockTransform
} from './blockStates'

/** Narrow hub/shell surfaces (also available as dedicated subpath exports). */
export * from './browserHub'
export * from './browserShell'

/** Deep adapters for post-open features (sessions, LSP, WASM language ops). */
export {
  openWebProjectSession,
  scaffoldWebProject,
  loadWebCapabilities,
  discoverWebProjectFiles,
  openWebWorldSession,
  classifyWebBedrockFiles,
  parseWebTextureSet,
  parseWebMcstructure,
  createWebMcstructure,
  createWebWorldLevelDat,
  applyWebMcstructureEdits,
  openWebMcstructureSession
} from './browserWeb'

export type { TranslationLookupEntry } from './lightningCache'

export {
  applyMcstructureEdits,
  createMcstructure,
  openMcstructureSession,
  parseMcstructure
} from './mcstructure'

export { WORLD_CHUNK_AXIS, dimensionId, openWorldSession } from './worldPreview'
export { packModelInstances } from './modelInstances'
export { createWorld, createVoidWorld } from './worldCreation'
export { createWorldLevelDat } from './levelDat'
export { createProjectSearch } from './projectSearch'
export { discoverProjectFiles } from './projectDiscovery'
export { listProjectDrafts, openProjectDraft, type ProjectDraft } from './projectDraft'
export {
  openLanguageServer,
  joinWorkspaceUri,
  relativePathFromWorkspaceUri,
  createVirtualWorkspaceRootUri,
  createNativeWorkspaceRootUri,
  normalizeRootUri
} from './lsp'
export {
  requestFeatureCatalog,
  requestFeatureGroup,
  requestFeatureGroups,
  requestFileReferences,
  requestUnusedFiles,
  requestModelAssets,
  requestFeatureVisual,
  includeBuildDependencies
} from './featureGroups'
export {
  classifyFeatureMembers,
  featureCopyTargets,
  copyFeature,
  decodeUtf8,
  isTextFilePath,
  projectFeatureSource,
  rewriteJsoncStrings,
  type FeatureCopy,
  type FeatureCopyOperation,
  type FeatureCopyOptions,
  type FeatureCopySource,
  type FeatureFileChoice,
  type FeatureMemberChoices,
  type FeatureMemberClass,
  type FeatureMemberRole
} from './featureCopy'
export {
  MISSING_BLOCK_TEXTURE,
  UNDECODED_BLOCK_TEXTURE,
  requestBiomeTints,
  requestBlockTextures,
  type BlockTextureBatch,
  type BlockTextureRequest,
  type BlockTextureTiles,
  type RequestBlockTextures,
  requestLightningFind,
  requestLightningFindMultiple,
  requestLightningCacheData,
  requestMaterials,
  requestSchemaValues,
  requestTextureFiles,
  requestWorldBlocks,
  requestTranslationFiles,
  requestTranslationLookup
} from './lightningCache'
export { runLocalCi, type CiReport } from './localCi'
export { parseIdeProjectConfig } from './projectConfig'
export { base64ToBytes } from './binary'
export { parseTextureSet } from './textureSet'
export {
  requestKnowledge,
  type DocPage,
  type DocResult,
  type KnowledgeRequest,
  type KnowledgeResponse,
  type VanillaFile,
  type VanillaText
} from './knowledge'
export {
  classifyBedrockFile,
  requestVanillaBlockModels,
  type VanillaBlockModelCatalog
} from './bedrockCatalog'
export type { WorldBlocks } from './worldBlockLibraryColumns'
export {
  removeStorage,
  requestStorage,
  requestVanillaCatalog,
  requestInstalledVanillaCatalog,
  requestVanillaFeatureCatalog,
  requestVanillaFile,
  vanillaQueries,
  requestVanillaInstallArchive,
  requestVanillaStatus,
  type MinecraftEdition,
  type StorageArea,
  type StorageEntry,
  type StorageScope,
  type VanillaCatalog,
  type VanillaCatalogFile,
  type VanillaCatalogOptions,
  type VanillaStatus,
  type VanillaVersion
} from './vanilla'
export {
  isJsonEditorBudgetError,
  requestJsonEditorModel,
  requestJsonEditorModels,
  requestJsonEditorViews,
  type JsonEditorView,
  requestJsonTransformers,
  requestJsonEditorCompletionPage,
  requestSchemaReferencePlaces
} from './jsonEditor'
export { dynamicEntryStarter } from './jsonDynamicProperties'
export { toIconName } from './iconify'
export { requestDocumentSymbols, requestWorkspaceSymbols } from './documentSymbols'
export { exportProject, importProjectMcaddon, downloadBytes } from './mcaddon'
export type { ExportProjectOptions, ExportSettings, ExportedProject } from './mcaddon'

export type {
  ProjectSearchQuery,
  ProjectSearchMatch,
  SearchDocument,
  OpenedProject,
  LanguageServerConnection,
  JsonEditorModel,
  JsonEditorProperty
} from './protocolEntry'

export { requestSymbolReferences } from './symbolReferences'

export { requestVanillaReleases, downloadVanillaRelease } from './vanilla'
