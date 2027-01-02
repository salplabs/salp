export type { WorkerRequest, WorkerMessage } from './buildWorkerProtocol'
/** Shared protocol types, handshake helpers, host errors, and IDE DTO aliases. */
export * from '@salplabs/protocol'

export {
  assertProtocol,
  HostFailure,
  hostErrorFromUnknown,
  isHostError,
  isCancellation
} from './protocol'

export { captureSessionChanges } from './sessionChanges'
export { base64ToBytes } from './binary'
export {
  PROJECT_CACHE_DIR,
  PROJECT_INTERNAL_DIR,
  PROJECT_TRASH_DIR,
  PROJECT_TYPES_DIR,
  isProjectInternalPath,
  isProjectTypesPath
} from './projectLayout'
export { packModelInstances } from './modelInstances'
export {
  VOXEL_CROSS_KIND,
  VOXEL_QUAD_WORDS,
  expandQuadRecord,
  expandQuadRecords,
  writeCrossQuads,
  writeRectQuad
} from './voxelQuads'

export type {
  SalpBuildMode,
  SessionConfiguration,
  SalpDiagnostic,
  BuildChange,
  DraftSource,
  TextSplice,
  TextVersion,
  NativeTerminalEvent,
  NativeTerminalSession,
  ProjectSession,
  ProjectOriginKind,
  ProjectPermissionState,
  ProjectCatalogEntry,
  LinkedLibraryEntry,
  ScaffoldPackType,
  ScaffoldFileSelection,
  ScaffoldIcon,
  ScaffoldOptions,
  ScaffoldResult,
  ScaffoldPackInfo,
  ScaffoldExperimentalInfo,
  ScaffoldPresetInfo,
  ScaffoldCatalog,
  FsEntryKind,
  FsEntry,
  ProjectFileSystem,
  McStructureSize,
  McStructureBlock,
  McStructureFace,
  McStructurePickBlock,
  McStructureQuad,
  McStructurePreview,
  McStructureEntityPreview,
  McStructureEdit,
  McStructureResize,
  AdaptiveVoxelBuffer,
  StructureRegionKey,
  StructureRegionPreview,
  StructureSceneSnapshot,
  StructureScenePatch,
  StructureVoxelChange,
  StructureVoxelChanges,
  WorldBlockDefinition,
  WorldBlockDiagnostic,
  WorldBlockFiles,
  WorldBlockLibrary,
  GitFileStatus,
  GitStatus,
  GitDiff,
  GitTextureDiff,
  GitBranch,
  GitHistoryEntry,
  GitRemote,
  GitNewRemote,
  GitPublishOutcome,
  GitPublishPlan,
  GitPublishRemote,
  GitOperationResult,
  GitConflict,
  GitConflictResolution,
  GitSequenceAction,
  ProjectGit,
  ProjectSearchQuery,
  ProjectSearchMatch,
  ProjectSearch,
  OpenedProject,
  ProjectHubCapabilities,
  WorldSyncDirection,
  WorldEntry,
  WorldsList,
  WorldSyncPlan,
  WorldIcon
} from './contracts'

export type {
  WorldDimension,
  WorldDimensionWire,
  WorldChunkPreview,
  WorldChunkOutcome,
  WorldChunkSummary,
  WorldDimensionDescriptor,
  WorldMetadata,
  WorldRegionMesh,
  WorldRegionMeshGroup,
  VoxelGpuMesh,
  VoxelModelInstance,
  VoxelModelInstances,
  WorldBlockReadResult,
  WorldRegionOccupancy,
  WorldRegionOutcome,
  WorldRegionLoadOptions,
  WorldRegionPickColumn,
  WorldPreviewSession,
  WorldBlockEditInput,
  WorldEditSummary
} from './worldPreview'

export type {
  LanguageServerConnection,
  OutsideChanges,
  OpenLanguageServerOptions,
  WorkspaceFileChange,
  WorkspaceSnapshot
} from './lsp'

export type {
  JsonEditorModel,
  JsonEditorProperty,
  JsonEditorEmbeddedLanguage,
  JsonEditorReference,
  JsonEditorConstraints,
  JsonEditorValue,
  JsonEditorCompletionPage,
  JsonEditorDynamicProperty,
  JsonEditorPropertyNamePattern,
  JsonEditorDiagnostic
} from './jsonEditor'
export type { JsonTransformers } from './jsonTransformers'

export type { ExtensionError } from './extensionJson'
export type {
  ExtensionManifest,
  ExtensionLanguageContribution,
  ExtensionLanguageIndentation
} from './extensionManifest'
export type { ThemeDocument } from './extensionTheme'
export type {
  ExtensionFileStore,
  ExtensionRecord,
  ExtensionScope,
  ExtensionSnapshot,
  ExtensionSource,
  ExtensionTheme
} from './extensions'

export type { FileIconAppearance, PackTypeInfo } from './fileTypeIcons'

export type {
  McStructureCreateOptions,
  McStructurePathOptions,
  McStructureSession
} from './mcstructure'

export type {
  JigsawPreviewDiagnostic,
  JigsawPreviewInput,
  JigsawPreviewResult
} from './jigsawPreview'

export type { WorldCreateOptions, WorldGenerator } from './worldCreation'

export type { PlanWorldSyncOptions } from './worldSync'

export type {
  LightningFindParams,
  LightningFindMultipleParams,
  LightningCacheDataParams,
  TranslationLookupParams,
  TranslationLookupEntry,
  TranslationLookupResult,
  TranslationFilesResult
} from './lightningCache'

export type {
  FeatureGroup,
  FeatureGroupMember,
  FileReferenceLink,
  FileReferences,
  FileReferenceSite,
  LspRequestConnection,
  ModelAssetOwner,
  ModelAssets,
  FeatureVisual,
  ModelGeometryBinding
} from './featureGroups'

export type { CommandBarSymbol } from './documentSymbols'
export type { IdeProjectConfigSnapshot } from './projectConfig'
export { LANGUAGE_INITIALIZATION } from './languageServer'
