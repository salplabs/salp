import type { StructureRegionKey } from '@salplabs/protocol'
import type { StructureEntityPreview as McStructureEntityPreview } from '@salplabs/protocol'
import type { StructureFace as McStructureFace } from '@salplabs/protocol'
import type { McStructureSize } from '@salplabs/protocol'
import type {
  SearchQuery,
  SearchMatch,
  SearchDocument,
  SourceReplacement
} from '@salplabs/protocol'
export type { SearchDocument, SourceReplacement } from '@salplabs/protocol'

export type {
  SalpCapabilities,
  BuildMode as SalpBuildMode,
  BuildOptions,
  BuildStats,
  BuildProgress,
  CommitPermit,
  HostError,
  ErrorCode
} from '@salplabs/protocol'
import type {
  BuildMode as SalpBuildMode,
  BuildStats,
  LintReport,
  LintRunRequest
} from '@salplabs/protocol'

export type SalpDiagnostic = {
  kind: 'salpDiagnostic'
  message: string
  path?: string
  line?: number
  column?: number
}
/** UI-facing diagnostic presentation; not a host wire DTO (see HostError). */

export type {
  NativeTerminalEvent,
  NativeTerminalOpened,
  FsEntryKind,
  FsEntry
} from '@salplabs/protocol'
import type { NativeTerminalOpened, FsEntry } from '@salplabs/protocol'

export type NativeTerminalSession = NativeTerminalOpened & {
  write: (input: string) => Promise<void>
  /** Stop what the shell is running, like Ctrl+C, and keep the shell. */
  interrupt: () => Promise<void>
  close: () => Promise<void>
}

export type { SourceDelta } from '@salplabs/protocol'
import type {
  ChangeKind,
  SessionChange as GeneratedSessionChange,
  SourceDelta
} from '@salplabs/protocol'

/** `insert` in place of the characters between two positions, in UTF-16 units. */
export interface TextSplice {
  readonly from: number
  readonly to: number
  readonly insert: string
}

/** One version of a text that is only put together as a string for those who need all of it. */
export interface TextVersion {
  toString(): string
  /** What to change in an earlier version to get this one, if that is known without reading both. */
  since(earlier: DraftSource): TextSplice | undefined
}
export type DraftSource = string | TextVersion

/**
 * Host wire `SessionChange` plus in-process overlays that keep `Uint8Array` payloads and texts as
 * they are (no `Array.from` copies or joined strings until a boundary needs them).
 */
export type BuildChange =
  | string
  | (Omit<Exclude<GeneratedSessionChange, string>, 'bytes' | 'source'> & {
      source?: DraftSource
      kind?: ChangeKind
      bytes?: Array<number> | Uint8Array
    })

/** A lint run against the session's project; the host supplies the root. */
export type ProjectLintOptions = Omit<LintRunRequest, 'rootPath'>
export type {
  LintCategory,
  LintDiagnostic,
  LintFix,
  LintFixMode,
  LintOverlay,
  LintRange,
  LintReport,
  LintSeverity,
  LintTextEdit
} from '@salplabs/protocol'

export interface ProjectSession {
  /** Read the last committed saved build graph without starting a build. */
  dependencyGraph?: () => Promise<import('@salplabs/protocol').BuildDependencyGraph>
  /**
   * Export what this session holds, unsaved edits included. Browser hosts pass
   * their version history in `exportLedger` and persist the returned one.
   */
  exportSession?: (
    request: Omit<import('@salplabs/protocol').ExportRequest, 'path' | 'sessionId'>
  ) => Promise<import('@salplabs/protocol').ExportResult>
  /**
   * Build the saved project. A `tracked` build reads only what changed since the
   * last build of this session, as far as the session was told. A `full` one
   * starts over, extensions included, and writes every output again.
   */
  build: (
    progress?: (phase: string) => void,
    options?: { tracked?: boolean; full?: boolean }
  ) => Promise<BuildStats>
  /**
   * Tell the session about files other programs change, and call `changed` for
   * them, until the returned function runs. Hosts without file events omit it.
   */
  watch?: (changed: () => void) => Promise<() => void>
  /** Run the shared project linter (project setup, language and plugin rules). */
  lint: (options: ProjectLintOptions) => Promise<LintReport>
  applyChanges: (changes: BuildChange[], progress?: (phase: string) => void) => Promise<SourceDelta>
  /** Switch development/release in place; the next build runs in the new mode. */
  setMode: (mode: SalpBuildMode) => Promise<void>
  /**
   * Switch profile or targets in place, or let the next build replace packs Salp
   * didn't write (`pack@target`). The next build publishes accordingly.
   */
  configure: (configuration: SessionConfiguration) => Promise<void>
  flushCache: () => Promise<void>
  cancel: () => void
  /** Own cancellation, commit draining, cache persistence, and release. */
  dispose: () => Promise<void>
}

/** Build options a session can change without reopening. */
export type SessionConfiguration = {
  /** Build profile; `dev` when unset. */
  profile?: string
  /** Target names or folders replacing the profile's targets. */
  targets?: string[]
  /** Packs the next successful build may replace, as `pack@target`. */
  overwrite?: string[]
}

/** Where a project lives relative to the host runtime. */
export type ProjectOriginKind = 'opfs' | 'fsa-library' | 'fsa-direct' | 'native'

export type ProjectPermissionState = 'granted' | 'prompt' | 'denied' | 'missing' | 'unknown'

export type ProjectCatalogEntry = {
  id: string
  name: string
  origin: ProjectOriginKind
  /** Absolute native path (Tauri) or logical key for browser origins. */
  locationKey: string
  /** Linked project folder id when origin is `fsa-library`. */
  libraryId?: string
  /** Whether the project is pinned to the Library favorites section. */
  favorite?: boolean
  lastOpenedAt: number
  createdAt: number
  permission: ProjectPermissionState
  valid?: boolean
  error?: string
}

export type LinkedLibraryEntry = {
  id: string
  name: string
  locationKey: string
  createdAt: number
  lastUsedAt: number
  permission: ProjectPermissionState
}

export type {
  ScaffoldPackType,
  ScaffoldResult,
  ScaffoldLibraryResult,
  ScaffoldPackInfo,
  ScaffoldExperimentalInfo,
  ScaffoldPresetInfo,
  ScaffoldCatalog
} from '@salplabs/protocol'
import type {
  ScaffoldRequest,
  ScaffoldFileSelection as WireScaffoldFileSelection
} from '@salplabs/protocol'

/** Form selection may leave preset values unset until serialization. */
export type ScaffoldFileSelection = Omit<WireScaffoldFileSelection, 'values'> &
  Partial<Pick<WireScaffoldFileSelection, 'values'>>

/** File-picker presentation metadata; only base64 is transmitted to the host. */
export type ScaffoldIcon = {
  name: string
  mime: 'image/png'
  base64: string
}

/** Populated form state derived from the generated host request. */
export type ScaffoldOptions = Omit<ScaffoldRequest, 'icon' | 'individualFiles'> &
  Required<
    Pick<
      ScaffoldRequest,
      'packTypes' | 'description' | 'author' | 'targetVersion' | 'experimentalGameplay'
    >
  > & { icon?: ScaffoldIcon; individualFiles: ScaffoldFileSelection[] }

export type ProjectFileSystem = {
  list: (path?: string) => Promise<FsEntry[]>
  readText: (path: string) => Promise<string>
  readBytes: (path: string) => Promise<Uint8Array>
  writeText: (path: string, content: string) => Promise<void>
  writeBytes: (path: string, bytes: Uint8Array) => Promise<void>
  /** Bounded binary batch; accepted writes drain before rejection. */
  writeFiles?: (files: readonly { path: string; bytes: Uint8Array }[]) => Promise<void>
  /** Write a new file; rejects when something is at `path` already, and leaves it alone. */
  createFile: (path: string, content?: string) => Promise<void>
  createDirectory: (path: string) => Promise<void>
  remove: (path: string) => Promise<void>
  rename: (from: string, to: string) => Promise<void>
  copy: (from: string, to: string) => Promise<void>
  exists: (path: string) => Promise<boolean>
}

export type { McStructureSize } from '@salplabs/protocol'

type BlockDefinition = import('@salplabs/protocol').BlockDefinition
export type McStructureBlock = BlockDefinition &
  Required<Pick<BlockDefinition, 'states' | 'version'>>

export type { StructureFace as McStructureFace } from '@salplabs/protocol'

export type { StructurePickBlock as McStructurePickBlock } from '@salplabs/protocol'

export type { StructureQuad as McStructureQuad } from '@salplabs/protocol'

/** Raw compact JSON; palette values retain the normalized block-state view. */
export type CompactStructurePreview =
  import('@salplabs/protocol').StructurePreviewWire<McStructureBlock>

/** Renderer facade: retained scenes and binary layer views enrich the shared DTO. */
export type McStructurePreview = Omit<
  CompactStructurePreview,
  'pickBlocks' | 'quads' | 'primaryBlockIndices' | 'secondaryBlockIndices'
> &
  Partial<Pick<CompactStructurePreview, 'pickBlocks' | 'quads'>> & {
    sceneGeneration?: number
    regions?: StructureRegionPreview[]
    /** Compatibility records/effective layer omitted from compact JSON. */
    faces?: McStructureFace[]
    blockIndices?: number[] | Int32Array
    /** Retained scene decoders supply typed layers instead of JSON arrays. */
    primaryBlockIndices?: CompactStructurePreview['primaryBlockIndices'] | Int32Array
    secondaryBlockIndices?:
      | NonNullable<CompactStructurePreview['secondaryBlockIndices']>
      | Int32Array
  }

export type { StructureEntityPreview as McStructureEntityPreview } from '@salplabs/protocol'

export type McStructureEdit = Omit<import('@salplabs/protocol').StructureEditInput, 'block'> & {
  block?: McStructureBlock | null
}

export type McStructureResize = McStructureSize

export type AdaptiveVoxelBuffer =
  | { kind: 'u8'; data: number[] | Uint8Array }
  | { kind: 'u16'; data: number[] | Uint16Array }
  | { kind: 'u32'; data: number[] | Uint32Array }

export type { StructureRegionKey } from '@salplabs/protocol'

/** One 32³ structure render region produced by the retained Rust session. */
export type StructureRegionPreview = {
  key: import('@salplabs/protocol').StructureRegionKey
  /** Effective layer (primary over secondary). */
  mesh: import('./worldPreview').VoxelGpuMesh
  /** Raw secondary layer, for inspecting co-located blocks. */
  secondaryMesh: import('./worldPreview').VoxelGpuMesh
  pickBlocks: import('@salplabs/protocol').StructurePickBlock[]
  secondaryPickBlocks: import('@salplabs/protocol').StructurePickBlock[]
}

export type StructureSceneSnapshot = {
  generation: number
  size: McStructureSize
  palette: McStructureBlock[]
  primary: AdaptiveVoxelBuffer
  secondary: AdaptiveVoxelBuffer
  regions: StructureRegionPreview[]
  entities?: McStructureEntityPreview[]
}

export type { StructureVoxelChange } from '@salplabs/protocol'

/** Packed voxel edits for retained structure patches (SoA, not object-per-voxel). */
export type StructureVoxelChanges = {
  index: Uint32Array
  primary: Int32Array
  secondary: Int32Array
}

export const EMPTY_STRUCTURE_VOXEL_CHANGES: StructureVoxelChanges = {
  index: new Uint32Array(0),
  primary: new Int32Array(0),
  secondary: new Int32Array(0)
}

export function structureVoxelChanges(
  entries: Array<{ index: number; primary: number; secondary: number }>
): StructureVoxelChanges {
  const index = new Uint32Array(entries.length)
  const primary = new Int32Array(entries.length)
  const secondary = new Int32Array(entries.length)
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i]!
    index[i] = entry.index
    primary[i] = entry.primary
    secondary[i] = entry.secondary
  }
  return { index, primary, secondary }
}

export type StructureScenePatch = {
  generation: number
  reset?: StructureSceneSnapshot
  paletteAppend?: McStructureBlock[]
  paletteTruncate?: number
  entities?: McStructureEntityPreview[]
  voxels: StructureVoxelChanges
  regions: StructureRegionPreview[]
  removedRegions?: StructureRegionKey[]
}

export type {
  WorldBlockDefinition,
  WorldBlockDiagnostic,
  WorldBlockFiles,
  WorldBlockLibrary
} from '@salplabs/protocol'

export type {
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
  GitSequenceAction
} from '@salplabs/protocol'
import type {
  GitStatus,
  GitDiff,
  GitBranch,
  GitHistoryEntry,
  GitRemote,
  GitNewRemote,
  GitPublishOutcome,
  GitPublishPlan,
  GitPublishRequest,
  GitOperationResult,
  GitConflictResolution,
  GitSequenceAction
} from '@salplabs/protocol'

/** Desktop Git facade. Browser projects intentionally leave this undefined. */
export type ProjectGit = {
  status: () => Promise<GitStatus>
  init: () => Promise<GitOperationResult>
  diff: (path?: string, staged?: boolean, originalPath?: string | null) => Promise<GitDiff>
  /** One file's index text without diffing it; null when the index has no text for it. */
  indexText: (path: string) => Promise<string | null>
  stage: (paths: string[]) => Promise<GitOperationResult>
  unstage: (paths: string[]) => Promise<GitOperationResult>
  applySelection: (
    path: string,
    expectedPatch: string,
    selectedLines: number[],
    staged: boolean
  ) => Promise<GitOperationResult>
  resolveConflict: (path: string, resolution: GitConflictResolution) => Promise<GitOperationResult>
  merge: (action: GitSequenceAction) => Promise<GitOperationResult>
  rebase: (action: GitSequenceAction) => Promise<GitOperationResult>
  discard: (paths: string[]) => Promise<GitOperationResult>
  commit: (message: string) => Promise<GitOperationResult>
  branches: () => Promise<GitBranch[]>
  checkout: (name: string) => Promise<GitOperationResult>
  createBranch: (name: string) => Promise<GitOperationResult>
  deleteBranch: (name: string) => Promise<GitOperationResult>
  history: (path?: string, limit?: number) => Promise<GitHistoryEntry[]>
  remotes: () => Promise<GitRemote[]>
  fetch: () => Promise<GitOperationResult>
  pull: () => Promise<GitOperationResult>
  push: () => Promise<GitOperationResult>
  /** Review publishing the current branch; `newRemote` is validated, not added. */
  publishPlan: (newRemote?: GitNewRemote | null) => Promise<GitPublishPlan>
  /** Push the reviewed commit with `--set-upstream`; a changed branch, HEAD or URL returns `stale`. */
  publish: (request: Omit<GitPublishRequest, 'rootPath'>) => Promise<GitPublishOutcome>
}

export type ProjectSearchQuery = Pick<SearchQuery, 'pattern'> &
  Partial<Omit<SearchQuery, 'pattern'>>
export type ProjectSearchMatch = SearchMatch

export type ProjectSearch = {
  dispose?: () => Promise<void>
  find: (
    query: ProjectSearchQuery,
    options?: { supersede?: boolean }
  ) => Promise<ProjectSearchMatch[]>
  planReplace: (
    query: ProjectSearchQuery,
    replacement: string,
    documents: SearchDocument[]
  ) => Promise<SourceReplacement[]>
}

export type OpenedProject = {
  id: string
  name: string
  origin: ProjectOriginKind
  locationKey: string
  libraryId?: string
  fs: ProjectFileSystem
  /** The folder on the web, which the language server reads by itself. */
  directoryHandle?: FileSystemDirectoryHandle
  git?: ProjectGit
  session: ProjectSession
  buildMode: SalpBuildMode
  /** The profile this project's session was configured with; unset until one is. */
  buildProfile?: string
}

export type ProjectHubCapabilities = {
  canOpenFolder: boolean
  canCreateOpfs: boolean
  canLinkLibrary: boolean
  canUseNative: boolean
  fileSystemAccess: boolean
  runtime: 'web' | 'tauri'
}

/** World Sync is desktop-only; see `packages/ide-runtime/src/worldSync.ts`. */
export type { SyncDirection as WorldSyncDirection } from '@salplabs/protocol'

export type { WorldEntry } from '@salplabs/protocol'

export type { WorldsList } from '@salplabs/protocol'

export type { SyncPlan as WorldSyncPlan } from '@salplabs/protocol'

export type { WorldIconDto as WorldIcon } from '@salplabs/protocol'
