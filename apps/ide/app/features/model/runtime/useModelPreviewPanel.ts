import { geometryChanges } from './geometryChanges'
import { whenSettled } from '~/runtime/settled'
import {
  createMemo,
  onCleanup,
  onSettled,
  createSignal,
  createEffect,
  getOwner,
  runWithOwner,
  until,
  untrack
} from '@solidjs/signals'
import type { ModelRuntime } from './runtime'

import {
  createTrailingDebouncer,
  hasPreviewableGeometry,
  geometryEntryFromValue,
  geometryFormatVersion,
  locatorOnlyWarning,
  type GeometryEntry
} from '@salplabs/editor-model'
import type {
  GeometryChange,
  ModelMaterialContext,
  ModelPreviewOverlay,
  ModelViewerAnimationState,
  ModelViewerCameraState,
  ModelViewerDisplayOptions,
  ModelViewerHit,
  ModelViewerProjection,
  ModelViewerSelection,
  ModelViewerTransformSpace,
  ModelViewerViewport
} from '@salplabs/model-viewer/editor'
import {
  assetPathsMatch,
  assetPathCandidates,
  type PreviewAssetStore,
  type PreviewTextureAsset
} from '~/shared/preview/assetStore'
import {
  createMissingAssets,
  missingTexture,
  type MissingAsset
} from '~/shared/preview/missingAssets'
import { viewAssetListener } from '~/shared/preview/assetListener'
import type { ModelPreviewContext } from '~/shared/preview/previewContext'
import {
  bonePatternMatcher,
  entityEffectNames,
  EntityRuntime,
  MaterialCatalog,
  type MaterialTraits
} from '@salplabs/model-viewer/core'
import {
  cullBlockGeometry,
  cullingRules,
  fullBlockGeometry,
  VANILLA_NEIGHBOURS,
  type CullingRule,
  type NeighbourKind
} from '../blockNeighbourhood'
import {
  blockPermutations as matchBlockPermutations,
  resolvedBlockComponents,
  terrainReference,
  blockConditionHolds,
  resolveCustomBlockModel,
  type BlockVisualKind,
  type BlockPermutationMatch
} from '~/features/voxel-studio/engine/blockModels'
import { loadWorldBlockLibrary } from '~/features/shared/worldBlocks'
import type { WorldBlockLibrary } from '@salplabs/ide-runtime/protocol'
import {
  editJsonc,
  Jsonc,
  childPointer,
  jsoncNodeLocation,
  jsoncNodeValue
} from '@salplabs/json-source'
import { cloneImageData } from '@salplabs/asset-source/imageData'
import { sameImageDataContent } from '~/features/texture/textureResourceValues'
import type { LinkedFiles } from '~/workbench/editor/linkedFiles'
import { isReadonlyResourcePath } from '~/workbench/resources/resourceAccess'
import { createStudioFileHistory } from '../studioFileHistory'
import {
  placeRenderControllerCopy,
  renderControllerCopyId,
  renderControllerCopyPath,
  switchRenderControllerEdit
} from '../renderControllerCopies'
import {
  firesEffect,
  isEffectKind,
  renameShortName,
  shortNameUsers,
  type EffectKind,
  type FileText,
  type ShortNameKind
} from '../shortNameRename'

import { nameClipEdit, unnameClipEdit } from '../entityTemplates'
import { createItemDisplayPreview, type ItemDisplayViewer } from './itemDisplayPreview'
import {
  blockPreviewContext,
  plainsTint,
  blockStates,
  defaultBlockStateValues,
  type BlockStateDefinition,
  type BlockStateValue
} from '../blockPreview'
import type { EntityPassRequest } from '@salplabs/model-viewer'
import type {
  ClipScenario,
  EntityScenario,
  EntityState,
  RenderFrame,
  TraceFrame,
  TransitionInspection
} from '@salplabs/model-viewer/core'
import type { ParticleDocument } from '@salplabs/particle-renderer/core'
import { createSetupCommands } from './setupCommands'
import { createSoundPreview } from './soundPreview'
import {
  createEntityEffectSet,
  NO_NAMES,
  type EffectLayerViewer,
  type EntityEffectSet
} from '../entityEffectSet'
import {
  clipScenarioFor,
  entityScripts,
  loadScenarioFile,
  scenarioFor,
  updateScenarioFile,
  type DriveTrack,
  type SavedScenario,
  type ScenarioFile,
  type ScenarioValues
} from '../entityScenario'
import { loadEntityState, restingTexturePath } from '../entityStateSources'
import { loadGeometryParents } from '../geometryParents'
import type { PreviewCameraView } from '~/shared/preview/previewContracts'
import { resolveBedrockFileType } from '~/utils/bedrockFileTypes'
import { shallowEqual } from '~/utils/shallowEqual'
import type { PreviewResource } from '~/workbench/resources/editorResources'
import { loadModelViewer } from '../loadModelViewer'
import { modelPreviewSeedKindForPath } from '../modelKinds'
import {
  BUILTIN_BLOCK_GEOMETRY_FORMAT,
  isBuiltinBlockGeometryId
} from '~/features/shared/vanillaModelCatalog'
import { resolveBuiltinBlockPreviewAssets, resolveGroupedPreviewAssets } from '../previewAssets'
import type {
  AttachablePreviewContext,
  GroupedGeometryEntry,
  ModelPreviewSelection
} from '../types'
import type { ModelViewportSettings } from './useModelSelectionState'

import {
  isBiomeTintAlbedoPath,
  type BiomeTintCategory,
  type BiomeTintLayerSelection
} from '~/features/biome/model/biomeTint'
import type { BiomeTintMethod } from '~/features/biome/model/biomeTintResolver'
import { createBiomeTintPreview } from '~/features/biome/biomeTintPreview'
import { textureCreateTargetForPath } from '~/shared/assets/textureCreateTarget'
import { isTgaPath } from '~/shared/image/imageCodec'
import {
  resolvePreviewColorMode,
  watchPreviewColorMode,
  type PreviewColorMode
} from '~/shared/preview/previewColorMode'
import { createModelPaint, type PixelRect, type Rgba } from '../modelPaint'

const FALLBACK_TEXTURE =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='

/** The schema location of a material an entity names. */
const MATERIAL_REFERENCE = 'bedrock/schema/general/reference/material.json'

/** The player an attachable is shown on: vanilla's humanoid in Steve's skin. */
const WEARER_GEOMETRY = 'geometry.humanoid.custom'
const WEARER_SKIN = 'textures/entity/steve'
const WEARER_PASS = '#wearer'

/** The brush saves PNG bytes, so it paints PNG textures only (not TGA or JPEG). */
const paintablePath = (path: string) => /\.png$/i.test(path) && !isReadonlyResourcePath(path)

export type ModelPreviewPanelInput = {
  path: string
  seedIdentifier?: string | null
  context: ModelPreviewContext | null
  /** The project files the studio edits beside the open one; without them it only shows. */
  files?: LinkedFiles | null
  previewResource: PreviewResource<ViewerHandle>
  attachableContext?: AttachablePreviewContext | null
  /** Optional live geometry supplied by the Model Studio. */
  geometryOverride?: GeometryEntry | null
  /** The `format_version` of the document `geometryOverride` comes from. */
  geometryFormat?: string | null
  textureOverride?: string | null
  /** Select combines camera orbiting with geometry picking. */
  editTool?: 'select' | 'move' | 'rotate' | 'scale' | 'pivot' | null
  editSelection?: {
    bone: string
    cube: number | null
    locator?: string | null
    face?: string | null
  } | null
  /** Additional multi-selected elements, outlined but not attached to the gizmo. */
  editExtraSelections?: readonly ModelViewerSelection[]
  editSnap?: boolean
  /** Projection, display toggles, gizmo space and snap increments of the editor. */
  viewportSettings?: ModelViewportSettings | null
  /** Session-only outliner visibility (bone names that should stay hidden). */
  hiddenBones?: string[]
  /** Read-only coordinate annotations rendered over the model. */
  coordinateOverlays?: readonly ModelPreviewOverlay[]
  /** Keep the viewport usable when no client geometry can be resolved. */
  allowEmptyModel?: boolean
}
type ModelPreviewPanelProps = Readonly<ModelPreviewPanelInput>
type ViewportHit = {
  bone: string
  cube: number | null
  locator?: string | null
  face?: string | null
}
type ViewportTransform = {
  selection: ViewportHit
  mode: 'move' | 'rotate' | 'scale'
  position: [number, number, number]
  rotation: [number, number, number]
  scale: [number, number, number]
  resize?: { axis: 0 | 1 | 2; side: 1 | -1; amount: number }
}
type ModelPreviewPanelCallbacks = {
  onSelectionChange?(selection: ModelPreviewSelection | null): void
  onViewportSelect?(selection: ViewportHit | null, options: { additive: boolean }): void
  onViewportHover?(hit: ModelViewerHit | null): void
  onCameraChange?(state: ModelViewerCameraState): void
  onViewportTransform?(payload: ViewportTransform): void
  /** Each step of a gizmo drag, its total so far, to show it live. */
  onViewportTransformLive?(payload: ViewportTransform): void
  onTextureLoaded?(asset: { path: string; url: string }): void
  /** Fired after geometry meshes are ready (initial mount or setModel). */
  onModelReady?(): void
}
type SavedCamera = {
  path: string
  seed: string | null
  /** Framed while the model was still unknown, and only overlays were drawn. */
  overlayOnly: boolean
  viewport: ModelViewerViewport
}

export type ViewerHandle = {
  loadedModel: Promise<void>
  heldBytes: () => number
  dispose: () => void
  positionCamera: (scale?: number, rotate?: boolean) => void
  getViewport?: () => ModelViewerViewport
  setViewport?: (viewport: ModelViewerViewport) => void
  requestRendering: (immediate?: boolean) => void
  pick: (clientX: number, clientY: number) => ViewportHit | null
  consumeTransformInteraction: () => boolean
  updateGeometry: (next: GeometryEntry, changes: readonly GeometryChange[]) => boolean
  setEditing: (
    selection: ViewportHit | null,
    mode: 'orbit' | 'move' | 'rotate' | 'scale' | 'pivot',
    extra?: readonly ModelViewerSelection[]
  ) => void
  setTransformEndListener: (listener: ((transform: ViewportTransform) => void) | undefined) => void
  setTransformChangeListener?: (
    listener: ((transform: ViewportTransform) => void) | undefined
  ) => void
  setSnap?: (
    enabled: boolean,
    values?: { translation?: number; rotation?: number; scale?: number }
  ) => void
  focusSelection: () => void
  setCameraView: (view: PreviewCameraView) => void
  setProjection?: (projection: ModelViewerProjection) => void
  getProjection?: () => ModelViewerProjection
  addCameraListener?: (listener: (state: ModelViewerCameraState) => void) => () => void
  setDisplayOptions?: (options: Partial<ModelViewerDisplayOptions>) => void
  setTransformSpace?: (space: ModelViewerTransformSpace) => void
  setHoverEnabled?: (enabled: boolean, listener?: (hit: ModelViewerHit | null) => void) => void
  setSize: (width: number, height: number) => void
  setTexture: (texturePath: string) => Promise<void>
  setModel: (
    modelData: GeometryEntry,
    texturePath: string,
    materialContext?: ModelMaterialContext
  ) => Promise<void>
  setCoordinateOverlays?: (overlays: readonly ModelPreviewOverlay[]) => void
  setHiddenBones?: (names: string[]) => void
  setHighlightedBones?: (bones: readonly string[]) => void
  rewindEntity?: (time: number | null) => void
  setEntityState?: (state: EntityState | null) => void
  setEntityScenario?: (scenario: EntityScenario, variables?: ScenarioValues) => void
  setClipScenario?: (scenario: ClipScenario | null) => void
  setParticleEffects?: (effects: ReadonlyMap<string, ParticleDocument>) => void
  particleEffectsLoaded?: (names: readonly string[]) => void
  setEffectLayer?: EffectLayerViewer['setEffectLayer']
  clearEffectLayer?: EffectLayerViewer['clearEffectLayer']
  setEntityRendering?: (
    enabled: boolean,
    onTextures?: (textures: string[]) => void,
    onPasses?: (passes: EntityPassRequest[]) => void
  ) => void
  setTextureLayers?: (urls: readonly string[]) => void
  openFrameCapture?: (
    width: number,
    height: number
  ) => Promise<{ frame(): HTMLCanvasElement | null; dispose(): void } | null>
  setGeometryPasses?: (
    passes: readonly {
      controller: string
      geometry: GeometryEntry
      textureUrls: readonly string[]
      material: string | null
      offset?: readonly [number, number, number]
    }[]
  ) => void
  setGeometryFormat?: (formatVersion: string | null) => void
  setItemDisplay?: ItemDisplayViewer['setItemDisplay']
  setColorMode?: (mode: 'dark' | 'light') => void
  setBiomeTint?: (
    color: [number, number, number] | null,
    category?: string | null,
    layers?: BiomeTintLayerSelection
  ) => void
  loadAnimations?: (animations: Record<string, unknown>) => void
  upsertAnimation?: (id: string, animation: unknown) => void
  removeAnimation?: (id: string) => boolean
  renameAnimation?: (from: string, to: string) => boolean
  playAnimation?: (id: string, options?: { exclusive?: boolean }) => boolean
  pauseAnimation?: (id?: string) => void
  seekAnimation?: (id: string, time: number) => boolean
  getAnimationState?: () => ModelViewerAnimationState
  listAnimationIds?: () => string[]
  sampleAnimationChannel?: (
    id: string,
    bone: string,
    channel: 'position' | 'rotation' | 'scale',
    times: readonly number[]
  ) => Array<[number, number, number] | null> | null
  getModel?: () => {
    getBoneMap: () => Map<string, unknown>
    animator: {
      getEntityRuntime(): {
        states: Record<string, string>
        trace: readonly TraceFrame[]
        /** The clips of the last frame and their weights. */
        current: readonly { id: string; weight: number }[]
        inspectTransitions(controllerId: string): TransitionInspection[]
        render(bones: readonly string[]): RenderFrame
        evaluate(expression: string): number
      } | null
    }
    bones?: string[]
    setTexture?: (url: string) => Promise<void>
    setTextureLayers?: (urls: readonly string[]) => Promise<void>
    setTextureImage?: (image: ImageData, dirty?: PixelRect) => void
    runEntity?: (seconds: number) => void
    instanceHasOwnTexture?: (instance: string | null) => boolean
  }
  texelAt?: (
    clientX: number,
    clientY: number
  ) => { texel: [number, number]; materialInstance: string | null } | null
}
/** A JSON file, from its editor if it is open. Nothing if it is missing or broken. */
async function readJson(context: ModelPreviewContext, path: string): Promise<unknown> {
  try {
    return context.assetStore
      ? (await context.assetStore.readAssetJson(path)).source
      : await context.parseJsonc(await context.readText(path))
  } catch {
    return null
  }
}

export function useModelPreviewPanel(
  props: ModelPreviewPanelProps,
  callbacks: ModelPreviewPanelCallbacks,
  runtime: Omit<ModelRuntime, 'panels'>
) {
  const owner = getOwner()
  const moduleLifetime = new AbortController()
  onCleanup(() => moduleLifetime.abort())
  /** The open entity's effect set (`entityEffects`). */
  let effectSet: { context: object; set: EntityEffectSet } | null = null
  const viewerModule = createMemo(() => loadModelViewer())

  const sessionViewState = runtime.viewState
  let canvasHost: HTMLElement | undefined
  const [canvasRef, setCanvasRef] = createSignal<HTMLCanvasElement | null>(null)
  const [loading, setLoading] = createSignal(true)
  const [error, setError] = createSignal<string | null>(null)
  const [status, setStatus] = createSignal<string | null>(null)
  /** Why a preview that may stay empty (`allowEmptyModel`) draws no model. */
  const [undrawnReason, setUndrawnReason] = createSignal<string | null>(null)
  const missing = createMissingAssets()
  /** Whether something was looked up before the index knew the project, so its absence means nothing. */
  let lookedUpEarly = false
  function reportMissing(part: string, assets: readonly MissingAsset[]) {
    if (assets.length && awaitsIndex()) lookedUpEarly = true
    else missing.report(part, assets)
  }
  const [geometry, setGeometry] = createSignal<GeometryEntry | null>(null)
  const [groupedGeometries, setGroupedGeometries] = createSignal<GroupedGeometryEntry[]>([])
  const [connectedGeometries, setConnectedGeometries] = createSignal<string[]>([])
  const [selectedGeometry, setSelectedGeometry] = createSignal<string | null>(null)
  const [connectedTextures, setConnectedTextures] = createSignal<string[]>([])
  const [selectedTexture, setSelectedTexture] = createSignal<string | null>(null)
  const [entityState, writeEntityState] = createSignal<EntityState | null>(null)
  /** Whether the lookup for the entity that shows this model has answered. */
  const [entityResolved, setEntityResolved] = createSignal(false)
  const [scenarioValues, writeScenarioValues] = createSignal<ScenarioValues>({})
  const [scenarioTracks, setScenarioTracks] = createSignal<Record<string, DriveTrack>>({})
  const [scenarioVariables, setScenarioVariables] = createSignal<ScenarioValues>({})
  // Plain mirrors: a setter's write is not readable from its signal until the next flush.
  let scenario: Required<Omit<SavedScenario, 'name'>> = { values: {}, tracks: {}, variables: {} }
  let clipScenario = clipScenarioFor({}, {}, {})
  /** Run the entity, when it runs, and the timeline's clips under the scenario. */
  function applyScenario(viewer: ViewerHandle) {
    viewer.setEntityScenario?.(
      scenarioFor(scenario.values, () => performance.now() / 1000, scenario.tracks),
      scenario.variables
    )
    viewer.setClipScenario?.(clipScenario)
  }
  function changeScenario(
    values: ScenarioValues,
    tracks: Record<string, DriveTrack>,
    variables: ScenarioValues
  ) {
    writeScenarioValues(values)
    setScenarioTracks(tracks)
    setScenarioVariables(variables)
    scenario = { values, tracks, variables }
    clipScenario = clipScenarioFor(values, tracks, variables, clipScenario.scripts)
    const viewer = viewerSnapshot()
    if (viewer) applyScenario(viewer)
  }
  // The timeline's clips read the variables the entity's scripts set.
  createEffect(
    () => entityState(),
    state => {
      const { values, tracks, variables } = scenario
      clipScenario = clipScenarioFor(values, tracks, variables, entityScripts(state))
      viewerSnapshot()?.setClipScenario?.(clipScenario)
    }
  )
  /**
   * The runtime changes while the viewer draws, and tells nobody. Whoever reads from it follows
   * this, which reports drawn frames at most every 150 ms, and none while the model stands still.
   */
  const [followRuntime, reportFrame] = createSignal<void>(undefined, { equals: false })
  let reporting: ReturnType<typeof setTimeout> | undefined
  const onRender = () => {
    reporting ??= setTimeout(() => {
      reporting = undefined
      reportFrame()
    }, 150)
  }
  onCleanup(() => clearTimeout(reporting))
  const liveControllerStates = createMemo<Record<string, string>>(
    () => {
      followRuntime()
      return { ...inspectionRuntime()?.states }
    },
    { equals: shallowEqual, lazy: true }
  )
  /**
   * The clips Play runs now, so Parts can mark them. A preview's resting entity and a variant
   * capture run the entity too, but they are not Play.
   */
  const liveClips = createMemo<readonly string[]>(
    () => {
      followRuntime()
      const clips = playing
        ? (viewerSnapshot()?.getModel?.().animator.getEntityRuntime()?.current ?? [])
        : []
      return clips.filter(clip => clip.weight > 0).map(clip => clip.id)
    },
    { equals: shallowEqual, lazy: true }
  )
  const sounds = createSoundPreview(() => props.context)
  onCleanup(sounds.dispose)

  /**
   * The entity to inspect: the running one while Play runs it, else a copy
   * settled at rest under the scenario's queries. Panels read states,
   * conditions and texture layers from it without posing the edited model.
   */
  let inspector: { state: EntityState; scenario: string; runtime: EntityRuntime } | null = null
  function inspectionRuntime(): Pick<
    EntityRuntime,
    'states' | 'render' | 'evaluate' | 'inspectTransitions'
  > | null {
    const live = viewerSnapshot()?.getModel?.().animator.getEntityRuntime()
    if (live) return live
    const state = entityState()
    if (!state?.definition) return (inspector = null)
    const values = scenarioValues()
    const tracks = scenarioTracks()
    const variables = scenarioVariables()
    const key = JSON.stringify([values, tracks, variables])
    if (inspector?.state === state && inspector.scenario === key) return inspector.runtime
    const scenario = scenarioFor(values, () => 0, tracks)
    const runtime = new EntityRuntime(state.definition, scenario)
    runtime.setScenario(scenario, variables)
    // A controller takes one transition per frame: a few frames reach the state it rests in.
    let states = ''
    for (let frame = 0; frame < 8; frame++) {
      runtime.tick(0)
      const next = JSON.stringify(runtime.states)
      if (next === states) break
      states = next
    }
    inspector = { state, scenario: key, runtime }
    return runtime
  }
  const [entityOwnerPath, setEntityOwnerPath] = createSignal<string | null>(null)
  const [blockDefinition, setBlockDefinition] = createSignal<{
    identifier: string
    states: BlockStateDefinition[]
  } | null>(null)
  const [blockStateValues, writeBlockStateValues] = createSignal<Record<string, BlockStateValue>>(
    {}
  )
  const [blockContext, setBlockContext] = createSignal<AttachablePreviewContext | null>(null)
  const [blockPermutations, setBlockPermutations] = createSignal<BlockPermutationMatch[]>([])
  /** The block file as parsed, read again after the studio writes it. */
  const [blockDocument, setBlockDocument] = createSignal<unknown>(null)
  /** Which look of the block the stage draws. */
  const [blockVisual, writeBlockVisual] = createSignal<BlockVisualKind>('placed')
  /** The resolved block library the stage drew from: terrain textures and geometries. */
  const [blockLibrary, setBlockLibrary] = createSignal<WorldBlockLibrary | null>(null)
  /** The image file of each texture reference (`textures/blocks/lamp`) the block's materials name. */
  const [blockTextureFiles, setBlockTextureFiles] = createSignal<Record<string, string>>({})
  /** The block that shows the open geometry file, when no entity or attachable does. */
  const [geometryBlock, setGeometryBlock] = createSignal<{
    path: string
    identifier: string | null
  } | null>(null)
  /** The texture files the model's owner names, beside those connected to the geometry. */
  const [ownerTextureFiles, setOwnerTextureFiles] = createSignal<string[]>([])
  const textureFiles = () => [...new Set([...connectedTextures(), ...ownerTextureFiles()])]
  /** The texture layers the render controllers draw now, bottom first, and those hidden in Paint. */
  const [textureLayers, writeTextureLayers] = createSignal<string[]>([])
  const [hiddenLayers, setHiddenLayers] = createSignal<ReadonlySet<string>>(new Set())
  const [neighbourhood, writeNeighbourhood] = createSignal<NeighbourKind>('none')
  const [cullingReport, setCullingReport] = createSignal<{
    culled: number
    skipped: number
  } | null>(null)
  const [wearerPass, setWearerPass] = createSignal<{
    pass: {
      controller: string
      geometry: GeometryEntry
      textureUrls: string[]
      material: string | null
    }
    assets: PreviewTextureAsset[]
  } | null>(null)
  const [fileEditNotice, setFileEditNotice] = createSignal<string | null>(null)
  async function stepFiles(back: boolean) {
    try {
      const result = back ? await fileHistory.undo() : await fileHistory.redo()
      setFileEditNotice(
        typeof result === 'object'
          ? `${result.changed} changed since; ${back ? 'undo' : 'redo'} would overwrite it.`
          : null
      )
      if (result === 'done') await exposed.reloadEntity()
    } catch (cause) {
      setFileEditNotice(cause instanceof Error ? cause.message : String(cause))
    }
  }
  /** The project's own copy of a file, never vanilla's at the same pack path: for edits and existence checks. */
  const readOwnText = async (context: ModelPreviewContext, path: string): Promise<string> => {
    // A file an undo removed can still have an open buffer with its last text.
    if (!(await ownFileExists(context, path))) throw new Error(`${path} does not exist.`)
    return (context.readProjectText ?? context.readText)(path)
  }
  const ownFileExists = (context: ModelPreviewContext, path: string) =>
    (context.readProjectBytes ?? context.readBytes)(path).then(
      () => true,
      () => false
    )
  const fileHistory = createStudioFileHistory(() => {
    const { context, files } = props
    return files && context?.writeText
      ? {
          files,
          exists: path => ownFileExists(context, path),
          // Undo compares against the project's file: vanilla's at the same path is not one.
          readText: path => readOwnText(context, path),
          readBytes: path => (context.readProjectBytes ?? context.readBytes)(path),
          createText: context.writeText,
          ...(context.writeBytes ? { createBytes: context.writeBytes } : {}),
          ...(context.removeFile ? { remove: context.removeFile } : {}),
          // The edit is made either way; a stale index only delays what it draws.
          settle: async () => context.settleEdits?.().catch(() => undefined)
        }
      : null
  })
  /** Changes with the entity's edited files; what the studio keeps beside the project is not one. */
  const entityFilesRevision = () =>
    (props.files?.opened() ?? [])
      .filter(document => !document.sourcePaths?.[0]?.startsWith('salp/'))
      .reduce((total, document) => total + document.revision.value, 0)
  let loadedFilesRevision = 0
  // A revert, or another editor's edit of the same file: draw what it holds now.
  createEffect(
    entityFilesRevision,
    revision => {
      if (untrack(() => revision === loadedFilesRevision)) return
      const timer = setTimeout(() => {
        if (untrack(entityFilesRevision) === loadedFilesRevision) return
        void untrack(async () => {
          await props.context?.settleEdits?.().catch(() => undefined)
          await reloadOwner()
        }).catch(() => undefined)
      }, 200)
      return () => clearTimeout(timer)
    },
    { defer: true }
  )
  let playUsers = 0
  let playing = false
  /** The current game view, readable right after a write. */
  let gameViewOn = false
  const EMPTY_GEOMETRY: GeometryEntry = {
    description: {
      identifier: 'geometry.server-entity-overlay',
      texture_width: 1,
      texture_height: 1
    },
    bones: []
  }
  const [liveTextureAsset, setLiveTextureAsset] = createSignal<PreviewTextureAsset | null>(null)
  const [materialTextureAssets, setMaterialTextureAssets] = createSignal<PreviewTextureAsset[]>([])
  const [liveTexture, setLiveTexture] = createSignal<{ path: string; url: string } | null>(null)
  let lastIncrementalGeometry: GeometryEntry | null = null
  /** The geometry on the stage, live edits included. */
  let drawnGeometry: GeometryEntry | null = null
  let pendingSceneUpdate: 'texture' | 'material' | null = null
  let resizeObserver: ResizeObserver | null = null
  let resizeDebouncer: ReturnType<typeof createTrailingDebouncer> | null = null
  let stopColorMode: (() => void) | undefined
  const [previewColorMode, setPreviewColorMode] =
    createSignal<PreviewColorMode>(resolvePreviewColorMode())
  const biomePreview = createBiomeTintPreview({
    preferences: runtime.biomeTint(
      () => props.context,
      () => selectedTexture() ?? props.textureOverride ?? props.path
    ),
    loaded: () => applyViewerBiomeTint(),
    fallback: () => applyViewerBiomeTint()
  })
  const {
    biomeTints,
    selectedBiomeTintId,
    biomeTintEnabled,
    biomeTintLayerSelection,
    biomeTintLoading,
    biomeTintError,
    biomeTintUsages,
    biomeTintCategoryOverride,
    inferredBiomeTintCategory,
    selectedBiomeTint,
    effectiveBiomeTintCategory,
    visibleBiomeTints
  } = biomePreview
  const [biomeTintOpen, setBiomeTintOpen] = createSignal(false)
  const isBlockPreview = createMemo(() => {
    const kind = modelPreviewSeedKindForPath(props.path)
    return kind === 'block' || kind === 'geometry'
  })
  const canSimulateBiomeTint = createMemo(() => {
    const texture = selectedTexture() ?? props.textureOverride
    return Boolean(
      texture &&
      textureCreateTargetForPath(texture, 'file').mode === 'block' &&
      isBiomeTintAlbedoPath(texture)
    )
  })
  const showBiomeTintLayerControls = createMemo(() =>
    isTgaPath(selectedTexture() ?? props.textureOverride ?? props.path)
  )
  const hasBiomePalette = createMemo(() => biomeTints().length > 0)
  const showBiomeTintControls = createMemo(
    () =>
      isBlockPreview() &&
      hasBiomePalette() &&
      (biomeTintUsages().length > 0 || canSimulateBiomeTint())
  )

  let assetChanged = () => {}
  const onAssetChange = viewAssetListener(() => assetChanged())
  function bindAssetSubscription(
    texturePath: string | null,
    materialPaths = materialTextureAssets().map(asset => asset.resolvedPath),
    changed = () => void refreshTextureFromDocument(texturePath)
  ) {
    textureDocumentUnsubscribe?.()
    textureDocumentUnsubscribe = null
    const store = assetStore()
    const paths = [...(texturePath ? [texturePath] : []), ...materialPaths]
    if (!store || !paths.length) return
    assetChanged = changed
    textureDocumentUnsubscribe = store.subscribeAsset(paths, onAssetChange)
  }

  function assetStore(): PreviewAssetStore | null {
    return props.context?.assetStore ?? null
  }

  let textureDocumentUnsubscribe: (() => void) | null = null

  let assetRequestGeneration = 0

  let mountedContext: ModelPreviewContext | null = null

  let mountedSeedIdentifier: string | null = null

  let mountedPath: string | null = null

  const runtimeSession = runtime.preview(() => props.previewResource)
  const viewer = runtimeSession.current
  const viewerSnapshot = runtimeSession.snapshot
  createEffect(
    runtime.isShown,
    shown => {
      if (shown) viewerSnapshot()?.requestRendering()
      else sounds.stop()
    },
    { defer: true }
  )
  /** The authored format of a geometry read from its file. */
  const [loadedFormat, setLoadedFormat] = createSignal<string | null>(null)
  /** While the block's states or look draw another geometry than the one open in the editor. */
  const [blockDrawsOther, setBlockDrawsOther] = createSignal(false)
  const editedGeometry = () => (blockDrawsOther() ? null : props.geometryOverride)
  const itemDisplay = createItemDisplayPreview({
    viewer,
    geometry: () => editedGeometry() ?? geometry(),
    formatVersion: () => (editedGeometry() ? (props.geometryFormat ?? null) : loadedFormat()),
    isBlock: () => blockDefinition() !== null
  })

  function syncPreviewColorMode() {
    const next = resolvePreviewColorMode()
    if (next === previewColorMode()) return
    setPreviewColorMode(next)
    viewerSnapshot()?.setColorMode?.(next)
  }

  function applyViewerBiomeTint(instance: ViewerHandle | null = viewerSnapshot()) {
    const tint = biomeTintEnabled[0]() ? selectedBiomeTint() : null
    const category = tint
      ? biomeTintUsages().length > 0 ||
        Object.keys(blockContext()?.materialTintMethods ?? {}).length > 0
        ? tint.category
        : effectiveBiomeTintCategory()
      : null
    const layers = showBiomeTintLayerControls()
      ? biomeTintLayerSelection[0]()
      : { normal: true, colorable: true }
    instance?.setBiomeTint?.(
      tint ? [tint.color.r / 255, tint.color.g / 255, tint.color.b / 255] : null,
      category,
      layers
    )
  }

  /** The brush painting on the model, or null when the viewport selects and orbits. */
  const [brush, writeBrush] = createSignal<{ color: Rgba; size: number } | null>(null)
  const paint = createModelPaint({
    texelAt: (clientX, clientY) => {
      const viewer = viewerSnapshot()
      const hit = viewer?.texelAt?.(clientX, clientY)
      // Faces drawing their own material instance texture are not the base texture.
      if (!hit || viewer?.getModel?.()?.instanceHasOwnTexture?.(hit.materialInstance)) return null
      return hit.texel
    },
    load: async previousSave => {
      const { context, files } = props
      const isCurrent = () => context === props.context && files === props.files
      const path = liveTexture()?.path
      if (!context || !path || !paintablePath(path)) return null
      const width = Number(geometry()?.description?.texture_width)
      await previousSave
      if (!isCurrent()) return null
      const image = await fileHistory.readTexture(path).catch(() => null)
      if (!image || !isCurrent()) return null
      return {
        path,
        image,
        isCurrent,
        scale: width ? image.width / width : 1,
        before: cloneImageData(image)
      }
    },
    show: (target, dirty) => {
      if (target.isCurrent() && liveTexture()?.path === target.path)
        viewerSnapshot()?.getModel?.()?.setTextureImage?.(target.image, dirty)
    },
    // Each stroke is one undo step of the texture file.
    save: async target => {
      if (!target.isCurrent()) return
      const before = target.before
      const after = cloneImageData(target.image)
      target.before = after
      try {
        await fileHistory.editTexture(target.path, current => {
          if (!sameImageDataContent(before, current))
            throw new Error(`${target.path} changed since; the stroke was not kept.`)
          return after
        })
        if (target.isCurrent()) setFileEditNotice(null)
      } catch (cause) {
        if (!target.isCurrent()) return
        setFileEditNotice(cause instanceof Error ? cause.message : String(cause))
        paint.reset()
        if (liveTexture()?.path === target.path) await refreshTextureFromDocument(target.path)
      }
    }
  })
  // A reloaded texture (another editor, or this brush's own save) is read again.
  createEffect(
    () => [props.context, props.files, liveTexture()?.url],
    () => paint.reset(),
    { defer: true }
  )

  /** Paint while the primary button is held; the stroke is one edit once it is released. */
  function startStroke(event: PointerEvent) {
    const current = brush()
    if (!current) return
    event.preventDefault()
    event.stopPropagation()
    const path = liveTexture()?.path
    const { context, files } = props
    const dab = (next: PointerEvent) => {
      if (context === props.context && files === props.files && path === liveTexture()?.path)
        void paint.dab(next.clientX, next.clientY, current.size, current.color)
    }
    const end = () => {
      window.removeEventListener('pointermove', dab, true)
      window.removeEventListener('pointerup', end, true)
      window.removeEventListener('pointercancel', end, true)
      void paint.end()
    }
    window.addEventListener('pointermove', dab, true)
    window.addEventListener('pointerup', end, true)
    window.addEventListener('pointercancel', end, true)
    dab(event)
  }

  /** Pointer-down position, so an orbit/pan drag never ends in a selection click. */
  let pointerDownAt: { x: number; y: number } | null = null
  const CLICK_DRAG_TOLERANCE_PX = 4

  function onViewportPointerDown(event: PointerEvent) {
    // The canvas is not focusable; focus the viewport so editor shortcuts
    // (arrow nudges, tool keys) leave whatever list or input had focus.
    const canvasRefValue2 = canvasRef()
    if (brush() && event.button === 0 && event.target === canvasRefValue2) {
      pointerDownAt = null
      startStroke(event)
      return
    }
    if (event.target === canvasRefValue2)
      (event.currentTarget as HTMLElement | null)?.focus({ preventScroll: true })
    pointerDownAt =
      event.button === 0 && event.target === canvasRefValue2
        ? { x: event.clientX, y: event.clientY }
        : null
  }

  function onViewportClick(event: MouseEvent) {
    if (event.button !== 0 || !props.editTool) return
    if (event.target !== canvasRef()) return
    const start = pointerDownAt
    pointerDownAt = null
    // A click whose press began elsewhere (e.g. a HUD menu that closed on
    // pointerdown) must not select or clear anything in the scene.
    if (!start) return
    const viewerValue3 = viewerSnapshot()
    if (Math.hypot(event.clientX - start.x, event.clientY - start.y) > CLICK_DRAG_TOLERANCE_PX) {
      // The pointer travelled: this click ends a camera drag. A gizmo drag
      // still has to be consumed so it cannot leak into the next click.
      viewerValue3?.consumeTransformInteraction()
      return
    }
    // TransformControls handles pointer input on the same WebGL canvas. Let an
    // axis/ring interaction win over the model behind it; all other canvas clicks
    // are ordinary selection clicks in the combined Select mode.
    if (viewerValue3?.consumeTransformInteraction()) {
      event.preventDefault()
      event.stopPropagation()
      return
    }
    callbacks.onViewportSelect?.(viewerValue3?.pick(event.clientX, event.clientY) ?? null, {
      additive: event.shiftKey || event.metaKey || event.ctrlKey
    })
    event.preventDefault()
  }

  function configureEditorControls() {
    const instance = viewerSnapshot()
    if (!instance) return
    instance.setTransformEndListener(transform => callbacks.onViewportTransform?.(transform))
    instance.setTransformChangeListener?.(transform =>
      callbacks.onViewportTransformLive?.(transform)
    )
    const settings = props.viewportSettings
    instance.setSnap?.(
      props.editSnap ?? false,
      settings ? { translation: settings.snapStep, rotation: settings.rotationSnapStep } : undefined
    )
    instance.setHiddenBones?.(props.hiddenBones ?? [])
    if (settings) {
      instance.setDisplayOptions?.({ grid: settings.grid, wireframe: settings.wireframe })
      instance.setTransformSpace?.(settings.transformSpace)
      if (instance.getProjection?.() !== settings.projection)
        instance.setProjection?.(settings.projection)
    }
    // Hover outlines only make sense where clicking selects something.
    instance.setHoverEnabled?.(props.editTool != null, hit => callbacks.onViewportHover?.(hit))
    // Shown as an item the model is scaled and turned: editing waits for the model view.
    const mode =
      !itemDisplay.itemDisplayContext() &&
      (props.editTool === 'move' ||
        props.editTool === 'rotate' ||
        props.editTool === 'scale' ||
        props.editTool === 'pivot')
        ? props.editTool
        : 'orbit'
    instance.setEditing(props.editSelection ?? null, mode, props.editExtraSelections ?? [])
  }

  async function showOverlayOnly(generation: number, reason: string | null) {
    if (!runtimeSession.isCurrent(generation)) return
    setGroupedGeometries([])
    setConnectedGeometries([])
    setSelectedGeometry(null)
    setConnectedTextures([])
    setSelectedTexture(null)
    setError(null)
    setUndrawnReason(reason)
    await applyGeometry(EMPTY_GEOMETRY, null, generation)
  }

  function emitSelection() {
    if (error()) {
      callbacks.onSelectionChange?.(null)
      return
    }
    callbacks.onSelectionChange?.({
      geometries: [...connectedGeometries()],
      textures: [...connectedTextures()],
      selectedGeometry: selectedGeometry(),
      selectedTexture: selectedTexture()
    })
  }

  createEffect(
    () => [
      connectedGeometries(),
      selectedGeometry(),
      connectedTextures(),
      selectedTexture(),
      error()
    ],
    () =>
      untrack(() => {
        emitSelection()
      }),
    { defer: true }
  )

  function releaseTextureAssets() {
    liveTextureAsset()?.release()
    setLiveTextureAsset(null)
    for (const asset of materialTextureAssets()) asset.release()
    setMaterialTextureAssets([])
    setLiveTexture(null)
    releaseLayerAssets()
    releasePassAssets()
    wearerPass()?.assets.forEach(asset => asset.release())
    setWearerPass(null)
    neighbourAsset?.release()
    neighbourAsset = null
    neighbourPasses = []
  }

  async function resolveMaterialContext(
    context: AttachablePreviewContext | null | undefined
  ): Promise<{ materialContext?: ModelMaterialContext; assets: PreviewTextureAsset[] }> {
    if (!context) return { assets: [] }
    const materials: Record<string, string> = {}
    for (const [key, value] of Object.entries(context.materials)) {
      if (typeof value === 'string') materials[key] = value
    }
    const tintMethods = context.materialTintMethods ?? {}
    const tints: Record<string, readonly [number, number, number]> = {}
    for (const [key, method] of Object.entries(tintMethods)) {
      const color = plainsTint(method)
      if (color) tints[key] = color
    }
    const resolvedEntries = await Promise.all(
      Object.entries(context.materialTexturePaths ?? {}).map(async ([key, path]) => {
        const asset = await loadTexture(path)
        return asset && { key, asset }
      })
    )
    const textures: Record<string, string> = {}
    const assets: PreviewTextureAsset[] = []
    for (const entry of resolvedEntries) {
      if (!entry) continue
      textures[entry.key] = entry.asset.url
      assets.push(entry.asset)
    }
    return {
      materialContext:
        Object.keys(materials).length || Object.keys(textures).length
          ? {
              materials,
              textures,
              ...(Object.keys(tintMethods).length ? { tintMethods, tints } : {}),
              ...(context.unshadedMaterials?.length ? { unshaded: context.unshadedMaterials } : {})
            }
          : undefined,
      assets
    }
  }

  /**
   * Replace the canvas element so a full remount gets a clean WebGL context
   * (dispose alone may leave the old context counted by the browser).
   */
  function replaceCanvas(): HTMLCanvasElement | null {
    const host = canvasHost
    if (!host) {
      return null
    }
    const next = document.createElement('canvas')
    next.className = 'block h-full w-full min-h-0'
    host.replaceChildren(next)
    setCanvasRef(next)
    return next
  }

  /** What the next viewer of this model needs to look from here. */
  function cameraToKeep(): SavedCamera | undefined {
    const viewport = viewerSnapshot()?.getViewport?.()
    if (!viewport || !mountedPath) return
    const overlayOnly = drawnGeometry === EMPTY_GEOMETRY
    // What stands in for a model that loads again must not replace the camera of the model.
    if (overlayOnly && savedCamera()?.overlayOnly === false) return
    return { path: mountedPath, seed: mountedSeedIdentifier, overlayOnly, viewport }
  }

  function savedCamera() {
    const saved = untrack(sessionViewState)?.modelCamera as SavedCamera | undefined
    return saved?.path === mountedPath && saved.seed === mountedSeedIdentifier ? saved : undefined
  }

  /** Runs before the pane goes, while its tab still accepts what it leaves behind. */
  function persistSession() {
    const camera = cameraToKeep()
    const session = props.path &&
      !props.geometryOverride && {
        path: props.path,
        selectedGeometry: selectedGeometry(),
        selectedTexture: selectedTexture()
      }
    if ((!camera && !session) || !untrack(sessionViewState)) return
    // Every update copies the state of the tab, so this is a single one.
    runtime.updateViewState(draft => {
      if (camera) draft.modelCamera = camera
      if (session) draft.modelPreviewSession = session
    })
  }

  function disposeViewerOnly(options?: { replaceCanvas?: boolean }) {
    resizeDebouncer?.cancel()
    releaseEntityEffects()
    const viewer = viewerSnapshot()
    if (viewer) effectSet?.set.detachViewer(viewer)
    releaseTextureAssets()
    runtimeSession.reset()
    if (options?.replaceCanvas) replaceCanvas()
  }

  function disposeAll() {
    textureDocumentUnsubscribe?.()
    textureDocumentUnsubscribe = null
    disposeViewerOnly()
    setGeometry(null)
    setConnectedGeometries([])
    setSelectedGeometry(null)
    setConnectedTextures([])
    setSelectedTexture(null)
  }

  /**
   * The image at `path`, decoded; one that is not there goes on the `absent`
   * list. Bedrock references normally omit the extension while the cache
   * stores the concrete image file, so this tries both forms.
   */
  async function loadTexture(
    path: string,
    absent?: MissingAsset[]
  ): Promise<PreviewTextureAsset | null> {
    const store = assetStore()
    if (!store) return null
    let unreadable = false
    for (const candidate of assetPathCandidates(path)) {
      const asset = await store.resolveAsset(candidate).catch(() => null)
      if (!asset) continue
      try {
        await asset.ready
        return asset
      } catch {
        asset.release()
        unreadable = true
      }
    }
    absent?.push(missingTexture(path, unreadable))
    return null
  }

  async function refreshTextureFromDocument(path: string | null) {
    if (!drawnGeometry || !viewerSnapshot()) return
    // Materials hold their own textures, which changing the base one leaves as they were.
    if (materialTextureAssets().length) {
      await applyGeometry(drawnGeometry, path, runtimeSession.generation())
      // The model was built again, without the wearer or neighbours drawn beside it.
      drawPasses()
    } else await applyTexture(path, runtimeSession.generation())
  }

  function canvasSize(): { width: number; height: number } {
    const canvas = canvasRef()
    const rect = canvas?.parentElement?.getBoundingClientRect()
    return {
      width: Math.max(1, Math.floor(rect?.width ?? 480)),
      height: Math.max(1, Math.floor(rect?.height ?? 360))
    }
  }

  async function resolveTextureUrl(
    texturePath: string | null,
    absent?: MissingAsset[]
  ): Promise<{
    url: string
    loadedPath: string | null
    asset: PreviewTextureAsset | null
  }> {
    const asset = texturePath ? await loadTexture(texturePath, absent) : null
    return {
      url: asset?.url ?? FALLBACK_TEXTURE,
      loadedPath: asset?.resolvedPath ?? null,
      asset
    }
  }

  /** Create the WebGL viewer once; later switches reuse the same context. */
  async function ensureViewer(
    geo: GeometryEntry,
    textureUrl: string,
    generation: number,
    materialContext?: ModelMaterialContext
  ): Promise<ViewerHandle | null> {
    const existing = viewerSnapshot()
    if (existing) {
      return existing
    }
    const canvas = canvasRef()
    if (!canvas || !runtimeSession.isCurrent(generation)) {
      return null
    }
    const { ModelEditorViewport } = await runWithOwner(owner, () =>
      until(viewerModule, { signal: moduleLifetime.signal })
    )
    if (!runtimeSession.isCurrent(generation)) {
      return null
    }
    const { width, height } = canvasSize()
    const instance = new ModelEditorViewport(canvas, geo as never, textureUrl, {
      // Outlines and wireframes alias badly on 1x displays; high-DPI screens
      // are already supersampled by the pixel ratio.
      antialias: window.devicePixelRatio < 2,
      width,
      height,
      colorMode: previewColorMode(),
      transparentBackground: true,
      materialContext,
      onRender,
      isShown: runtime.isShown,
      onLost: () => {
        // Geometry switches advance the generation but keep the same viewer.
        if (viewerSnapshot() === instance || runtimeSession.isCurrent(generation))
          setError('The graphics card stopped responding. Close and reopen this file to see it.')
      }
    }) as unknown as ViewerHandle
    await instance.loadedModel
    if (!runtimeSession.isCurrent(generation)) {
      instance.dispose()
      return null
    }
    instance.setColorMode?.(previewColorMode())
    applyViewerBiomeTint(instance)
    instance.setCoordinateOverlays?.(props.coordinateOverlays ?? [])
    instance.positionCamera()
    // Layout may not be final on first paint — resize once the host has dimensions.
    requestAnimationFrame(() => {
      if (!runtimeSession.isCurrent(generation) || viewerSnapshot() !== instance) {
        return
      }
      const size = canvasSize()
      instance.setSize(size.width, size.height)
      instance.requestRendering(true)
    })
    if (!runtimeSession.attach(instance, generation)) return null
    configureEditorControls()
    // After the settings, whose projection can be the one of an item that was shown.
    const saved = savedCamera()
    if (saved?.overlayOnly === (geo === EMPTY_GEOMETRY)) instance.setViewport?.(saved.viewport)
    instance.addCameraListener?.(state => callbacks.onCameraChange?.(state))
    callbacks.onModelReady?.()
    return instance
  }

  async function refreshBiomeTints(
    texturePath = selectedTexture() ?? props.textureOverride ?? props.path,
    generation = runtimeSession.generation(),
    discoverProjectFiles = biomeTintOpen() || biomeTintEnabled[0]()
  ): Promise<boolean> {
    const context = props.context
    const isCurrent = () =>
      generation === runtimeSession.generation() &&
      mountedPath === props.path &&
      mountedContext === context &&
      (selectedTexture() ?? props.textureOverride ?? props.path) === texturePath
    return biomePreview.refreshBiomeTints(context, texturePath, isCurrent, discoverProjectFiles)
  }

  function setBiomeTintCategoryOverride(category: BiomeTintCategory | null) {
    if (biomeTintUsages().length > 0) return
    biomePreview.setBiomeTintCategoryOverride(category)
    const texturePath = selectedTexture() ?? props.textureOverride
    const geometryValue4 = drawnGeometry
    if (geometryValue4 && texturePath) {
      void applyGeometry(geometryValue4, texturePath, runtimeSession.generation())
    } else {
      applyViewerBiomeTint()
    }
  }

  createEffect(
    () => [selectedBiomeTintId[0](), biomeTintEnabled[0](), biomeTintLayerSelection[0]()],
    () => untrack(() => applyViewerBiomeTint()),
    { defer: true }
  )
  createEffect(effectiveBiomeTintCategory, () => untrack(() => applyViewerBiomeTint()), {
    defer: true
  })
  createEffect(
    // Mount owns the initial texture and its failure handling. A choice made
    // during the load still needs applying once the geometry is ready.
    () => (loading() ? undefined : selectedTexture()),
    (texturePath, previousTexturePath) =>
      untrack(() => {
        if (!texturePath || texturePath === previousTexturePath || !geometry()) return
        if (previousTexturePath === undefined && liveTexture()?.path === texturePath) return
        const generation = runtimeSession.generation()
        void refreshBiomeTints(texturePath, generation).then(applied => {
          const geometryValue5 = drawnGeometry
          if (!applied || !viewerSnapshot() || !geometryValue5 || selectedTexture() !== texturePath)
            return
          void applyGeometry(geometryValue5, texturePath, generation)
        })
      }),
    { defer: true }
  )
  createEffect(
    () => biomeTintOpen(),
    open =>
      untrack(() => {
        if (!open || !showBiomeTintControls()) return
        const texturePath = selectedTexture() ?? props.textureOverride ?? props.path
        const generation = runtimeSession.generation()
        void refreshBiomeTints(texturePath, generation, true).then(applied => {
          const geometryValue6 = drawnGeometry
          if (!applied || !viewerSnapshot() || !geometryValue6 || selectedTexture() !== texturePath)
            return
          void applyGeometry(geometryValue6, texturePath, generation).then(
            () => {
              if (runtimeSession.isCurrent(generation)) drawPasses()
            },
            cause => {
              if (runtimeSession.isCurrent(generation))
                setError(cause instanceof Error ? cause.message : String(cause))
            }
          )
        })
      }),
    { defer: true }
  )

  async function applyTexture(
    texturePath: string | null,
    generation: number,
    request = ++assetRequestGeneration
  ) {
    const geo = geometry()
    if (!geo || !runtimeSession.isCurrent(generation) || request !== assetRequestGeneration) {
      return
    }

    const previousAsset = liveTextureAsset()
    const absent: MissingAsset[] = []
    const { url, loadedPath, asset } = await resolveTextureUrl(texturePath, absent)
    if (!runtimeSession.isCurrent(generation) || request !== assetRequestGeneration) {
      asset?.release()
      return
    }

    const hadViewer = viewerSnapshot() != null
    const instance = await ensureViewer(geo, url, generation)
    if (!instance || !runtimeSession.isCurrent(generation) || request !== assetRequestGeneration) {
      asset?.release()
      return
    }

    // New viewers already load with `url`; only swap on an existing context.
    if (hadViewer) {
      await instance.setTexture(url)
    }
    if (!runtimeSession.isCurrent(generation) || request !== assetRequestGeneration) {
      asset?.release()
      return
    }
    previousAsset?.release()
    setLiveTextureAsset(asset)
    setLiveTexture(loadedPath ? { path: loadedPath, url } : null)
    if (loadedPath) callbacks.onTextureLoaded?.({ path: loadedPath, url })
    setStatus(null)
    reportMissing('texture', absent)
    bindAssetSubscription(loadedPath ?? texturePath)
  }

  async function applyGeometry(
    geo: GeometryEntry,
    texturePath: string | null,
    generation: number,
    tints?: Promise<boolean>
  ) {
    const request = ++assetRequestGeneration
    setGeometry(geo)
    drawnGeometry = geo
    const previousAsset = liveTextureAsset()
    const previousMaterialAssets = materialTextureAssets()
    const input =
      props.attachableContext ??
      blockContext() ??
      groupedGeometries().find(entry => entry.geometryId === geo.description?.identifier)
        ?.attachableContext
    // Watch the incoming textures while the catalog, tints and viewer catch up.
    let pixelsChanged = false
    bindAssetSubscription(texturePath, Object.values(input?.materialTexturePaths ?? {}), () => {
      pixelsChanged = true
    })
    let revision = props.context?.revision?.()
    let absent: MissingAsset[] = []
    let [texture] = await Promise.all([resolveTextureUrl(texturePath, absent), tints])
    const current = () => runtimeSession.isCurrent(generation) && request === assetRequestGeneration
    if (!current()) {
      texture.asset?.release()
      return
    }
    let [material, materialCatalog] = await Promise.all([
      resolveMaterialContext(input),
      projectMaterialCatalog()
    ])
    let published = false
    try {
      while (current()) {
        if (pixelsChanged) {
          pixelsChanged = false
          texture.asset?.release()
          for (const entry of material.assets) entry.release()
          absent = []
          ;[texture, material] = await Promise.all([
            resolveTextureUrl(texturePath, absent),
            resolveMaterialContext(input)
          ])
          continue
        }
        if (tints && revision !== props.context?.revision?.()) {
          revision = props.context?.revision?.()
          ;[materialCatalog] = await Promise.all([
            projectMaterialCatalog(),
            refreshBiomeTints(texturePath ?? props.path, generation)
          ])
          continue
        }
        const biomeTintUsagesValue7 = biomeTintUsages()
        // A block says how it tints; the index knows it only for the texture, and a write later.
        const declaredTints: Record<string, string> = material.materialContext?.tintMethods
          ? { ...(material.materialContext.tintMethods as Record<string, string>) }
          : {}
        const declaresTints = Object.keys(declaredTints).length > 0
        const tintMethods = declaresTints
          ? declaredTints
          : Object.fromEntries(
              biomeTintUsagesValue7.map(usage => [usage.materialInstance, usage.tintMethod])
            )
        const effectiveBiomeTintCategoryValue8 = effectiveBiomeTintCategory()
        const fallbackTintMethod: BiomeTintMethod | null =
          !declaresTints && biomeTintUsagesValue7.length === 0
            ? effectiveBiomeTintCategoryValue8 === 'foliage'
              ? 'default_foliage'
              : effectiveBiomeTintCategoryValue8
            : null
        if (fallbackTintMethod) {
          for (const name of new Set([
            ...Object.keys(material.materialContext?.materials ?? {}),
            ...Object.keys(material.materialContext?.textures ?? {}),
            ...Object.keys(material.materialContext?.tintMethods ?? {})
          ])) {
            tintMethods[name] = fallbackTintMethod
          }
        }
        const tinted: ModelMaterialContext | undefined =
          Object.keys(tintMethods).length > 0 || fallbackTintMethod
            ? {
                ...(material.materialContext ?? {}),
                tintMethods,
                defaultTintMethod: tintMethods.default ?? tintMethods['*'] ?? fallbackTintMethod
              }
            : material.materialContext
        const materialContext: ModelMaterialContext | undefined = materialCatalog
          ? { ...(tinted ?? {}), materialCatalog }
          : tinted
        const existing = viewerSnapshot()
        if (existing) await existing.setModel(geo, texture.url, materialContext)
        else await ensureViewer(geo, texture.url, generation, materialContext)
        if (!current()) break
        // The viewer may itself have taken long enough for either input to change.
        if (pixelsChanged || (tints && revision !== props.context?.revision?.())) continue
        if (existing) applyViewerBiomeTint(existing)
        previousAsset?.release()
        for (const entry of previousMaterialAssets) entry.release()
        const { url, loadedPath, asset } = texture
        published = true
        setLiveTextureAsset(asset)
        setMaterialTextureAssets(material.assets)
        setLiveTexture(loadedPath ? { path: loadedPath, url } : null)
        if (loadedPath) callbacks.onTextureLoaded?.({ path: loadedPath, url })
        setStatus(null)
        reportMissing('texture', absent)
        bindAssetSubscription(
          loadedPath ?? texturePath,
          material.assets.map(asset => asset.resolvedPath)
        )
        if (existing) callbacks.onModelReady?.()
        return
      }
    } finally {
      if (!published) {
        if (current()) bindAssetSubscription(texturePath)
        texture.asset?.release()
        for (const entry of material.assets) entry.release()
      }
    }
  }

  /** Drop what the last file's block resolved to, so another file never draws its materials. */
  function forgetBlock() {
    setBlockDefinition(null)
    writeBlockStateValues({})
    setBlockContext(null)
    setBlockPermutations([])
    setBlockDocument(null)
    setBlockLibrary(null)
    setBlockTextureFiles({})
    setGeometryBlock(null)
    blockShape = null
  }

  /** Whether the project or its index is still on its way, so finding nothing is no answer yet. */
  function awaitsIndex() {
    const context = props.context
    return !context || (context.indexReady?.() === false && !context.indexError?.())
  }

  async function mountViewer(preferredGeometryId?: string | null) {
    const seedIdentifier = props.seedIdentifier ?? null
    const sameSource =
      mountedPath === props.path &&
      mountedSeedIdentifier === seedIdentifier &&
      mountedContext === props.context
    // Keep the WebGL context across geometry/texture switches within this tab,
    // but never carry a viewer across source paths or project contexts.
    const keepSelection = sameSource && preferredGeometryId != null
    const keepViewer = keepSelection && viewerSnapshot() != null
    // An update from the old texture must not supersede the incoming model.
    textureDocumentUnsubscribe?.()
    textureDocumentUnsubscribe = null
    if (!keepViewer) {
      const camera = cameraToKeep()
      if (camera)
        runtime.updateViewState(draft => {
          draft.modelCamera = camera
        })
      disposeViewerOnly({ replaceCanvas: true })
    }
    if (!sameSource) forgetBlock()
    mountedPath = props.path
    mountedSeedIdentifier = seedIdentifier
    mountedContext = props.context
    const generation = runtimeSession.begin()
    pendingSceneUpdate = null
    await resolveBedrockFileType(props.path)
    if (!runtimeSession.isCurrent(generation)) return
    setGeometry(null)
    drawnGeometry = null
    if (!keepSelection) {
      setGroupedGeometries([])
      setConnectedGeometries([])
      setSelectedGeometry(null)
      setConnectedTextures([])
      setSelectedTexture(null)
    }
    setLoading(true)
    setError(null)
    setStatus(null)
    setUndrawnReason(null)
    missing.clear()
    lookedUpEarly = false
    const early = awaitsIndex()
    // Wait a frame so the host has layout; never put <canvas> in the template
    // (replacing it would discard the imperative WebGL context).
    await whenSettled()
    if (!runtimeSession.isCurrent(generation)) {
      return
    }
    let canvas = canvasRef()
    if (!canvas || (!keepViewer && !canvas.isConnected)) {
      canvas = replaceCanvas()
    }
    const ctx = props.context
    if (!canvas) {
      setLoading(false)
      setError('Preview is not available.')
      return
    }
    if (!ctx && !props.allowEmptyModel) return

    const preferredId = preferredGeometryId ?? props.seedIdentifier ?? null
    // Loads beside the geometry: the texture it picks is the default skin.
    // Parts waits for this file's own entity lookup before offering a setup.
    setEntityResolved(false)
    const resting = ctx
      ? restingState(ctx, () => runtimeSession.isCurrent(generation))
      : Promise.resolve(null)
    void openBlock()

    try {
      if (!ctx) {
        await showOverlayOnly(generation, null)
        return
      }
      // The editor's own geometry: an empty one (a new file) is a model to start building.
      if (props.geometryOverride) {
        setConnectedGeometries([
          props.geometryOverride.description?.identifier ?? 'geometry.unknown'
        ])
        setSelectedGeometry(props.geometryOverride.description?.identifier ?? null)
        setConnectedTextures(props.textureOverride ? [props.textureOverride] : [])
        setSelectedTexture(props.textureOverride ?? null)
        await applyGeometry(
          props.geometryOverride,
          props.textureOverride ?? null,
          generation,
          refreshBiomeTints(props.textureOverride ?? props.path, generation)
        )
        // The visual editor saves as 1.12.0, so its geometry reads as modern.
        if (runtimeSession.isCurrent(generation)) viewerSnapshot()?.setGeometryFormat?.(null)
        void resting.then(state => {
          if (!runtimeSession.isCurrent(generation)) return
          writeEntityState(state)
          applyEntity(state)
        })
        setStatus(locatorOnlyWarning(props.geometryOverride))
        return
      }
      setStatus('Resolving connected assets…')
      const seedKind = modelPreviewSeedKindForPath(props.path)
      const grouped = await resolveGroupedPreviewAssets(ctx, props.path, seedKind)
      if (!runtimeSession.isCurrent(generation)) {
        return
      }
      reportMissing('model', grouped?.missing ?? [])
      const showNoModel = async (reason: string) => {
        if (props.allowEmptyModel) await showOverlayOnly(generation, reason)
        else setError(reason)
      }
      const applyBuiltinBlock = async (): Promise<boolean> => {
        if (seedKind !== 'block') return false
        const builtin = await resolveBuiltinBlockPreviewAssets(ctx, props.path).catch(() => null)
        if (!runtimeSession.isCurrent(generation) || !builtin) return false
        const previousSelectedTexture = selectedTexture()
        const texturePath =
          previousSelectedTexture && builtin.texturePaths.includes(previousSelectedTexture)
            ? previousSelectedTexture
            : (builtin.texturePaths[0] ?? null)
        setConnectedGeometries([builtin.geometry.description?.identifier ?? 'geometry.unknown'])
        setSelectedGeometry(builtin.geometry.description?.identifier ?? null)
        setConnectedTextures([...builtin.texturePaths])
        setSelectedTexture(texturePath)
        setStatus('Loading texture…')
        setLoadedFormat(BUILTIN_BLOCK_GEOMETRY_FORMAT)
        await applyGeometry(
          builtin.geometry,
          texturePath,
          generation,
          refreshBiomeTints(texturePath ?? props.path, generation)
        )
        return true
      }

      if (!grouped || grouped.geometries.length === 0) {
        if (await applyBuiltinBlock()) return
        // An entity that draws nothing yet still names itself in Parts while it is set up.
        void resting.then(state => {
          if (runtimeSession.isCurrent(generation)) writeEntityState(state)
        })
        if (grouped?.missing.length) {
          // `missing` says why; only the overlays are left to draw.
          if (props.allowEmptyModel) await showOverlayOnly(generation, null)
          return
        }
        await showNoModel('No geometry found for this file.')
        return
      }

      setGroupedGeometries(grouped.geometries)
      setConnectedGeometries(grouped.geometries.map(entry => entry.geometryId))
      const cachedSession = sessionViewState()?.modelPreviewSession as
        | {
            path?: string
            selectedGeometry?: string | null
            selectedTexture?: string | null
          }
        | undefined
      const session =
        !keepSelection && cachedSession?.path === props.path ? cachedSession : undefined
      const pickId =
        session?.selectedGeometry &&
        grouped.geometries.some(entry => entry.geometryId === session.selectedGeometry)
          ? session.selectedGeometry
          : preferredId && grouped.geometries.some(entry => entry.geometryId === preferredId)
            ? preferredId
            : (grouped.geometries[0]?.geometryId ?? null)
      setSelectedGeometry(pickId)
      const entry = grouped.geometries.find(geo => geo.geometryId === pickId)
      if (!entry) {
        setError('Could not resolve geometry for this file.')
        return
      }

      setStatus('Loading geometry…')
      const geometryId = entry.geometryId
      const document = await readJson(ctx, entry.geometryPath)
      if (!runtimeSession.isCurrent(generation)) {
        return
      }
      // A legacy child may inherit from a parent in another file.
      const parent = document ? await loadGeometryParents(ctx, document) : undefined
      const parsed = document ? geometryEntryFromValue(document, geometryId, { parent }) : null
      if (!runtimeSession.isCurrent(generation)) {
        return
      }
      if (!parsed) {
        if (isBuiltinBlockGeometryId(geometryId) && (await applyBuiltinBlock())) return
        await showNoModel(
          geometryId
            ? `Geometry "${geometryId}" not found in ${entry.geometryPath}`
            : `Could not parse geometry in ${entry.geometryPath}`
        )
        return
      }
      if (!hasPreviewableGeometry(parsed)) {
        if (
          props.allowEmptyModel &&
          isBuiltinBlockGeometryId(geometryId) &&
          (await applyBuiltinBlock())
        )
          return
        await showNoModel(
          `Geometry "${geometryId ?? 'unknown'}" has no renderable cubes or meshes.`
        )
        return
      }

      setConnectedTextures([...entry.texturePaths])
      const state = await resting
      if (!runtimeSession.isCurrent(generation)) return
      const restingTexture = restingTexturePath(entry.texturePaths, state?.texture)
      const previousSelectedTexture = selectedTexture()
      const nextTexturePath =
        session?.selectedTexture && entry.texturePaths.includes(session.selectedTexture)
          ? session.selectedTexture
          : previousSelectedTexture && entry.texturePaths.includes(previousSelectedTexture)
            ? previousSelectedTexture
            : (restingTexture ?? entry.texturePaths[0] ?? null)
      setSelectedTexture(nextTexturePath)

      setStatus('Loading texture…')
      await applyGeometry(
        parsed,
        nextTexturePath,
        generation,
        refreshBiomeTints(nextTexturePath ?? props.path, generation)
      )
      if (runtimeSession.isCurrent(generation)) {
        // The format first: rest clips read bind poses through it.
        viewerSnapshot()?.setGeometryFormat?.(geometryFormatVersion(document))
        setLoadedFormat(geometryFormatVersion(document))
        writeEntityState(state)
        applyEntity(state)
      }
      setStatus(locatorOnlyWarning(parsed))
    } catch (err) {
      if (runtimeSession.isCurrent(generation)) {
        const reason = err instanceof Error ? err.message : String(err)
        if (props.allowEmptyModel) {
          await showOverlayOnly(generation, reason)
        } else {
          drawnGeometry = null
          setError(reason)
        }
      }
    } finally {
      if (runtimeSession.isCurrent(generation)) {
        const isEmpty = !drawnGeometry || drawnGeometry === EMPTY_GEOMETRY
        if (early && isEmpty && !props.geometryOverride) {
          // The new context or index revision loads it again.
          setError(null)
          setStatus(null)
        } else setLoading(false)
        if (!drawnGeometry && viewerSnapshot()) disposeAll()
      }
    }
  }

  /**
   * A client entity or attachable rests as in the game, like its thumbnail:
   * the clips its controllers start, the parts and texture its render
   * controllers pick. Geometry edits load it too, for the Play dock, but
   * show the bind pose until the dock runs the entity. An answer that is no
   * longer `wanted` is dropped before it replaces a known owner.
   */
  async function restingState(
    context: ModelPreviewContext,
    wanted: () => boolean = () => true
  ): Promise<EntityState | null> {
    const kind = modelPreviewSeedKindForPath(props.path)
    // A behavior entity or a geometry rests as the client entity that shows it.
    const visual =
      kind === 'entity' || kind === 'geometry'
        ? await Promise.resolve(context.requestFeatureVisual?.(props.path)).catch(() => null)
        : null
    if (!wanted()) return null
    const owner =
      kind === 'clientEntity' || kind === 'attachable'
        ? props.path
        : visual?.type === 'model'
          ? visual.owner.path
          : null
    setEntityOwnerPath(owner)
    // The owner's textures, so render controller references resolve while editing too.
    const ownerTextures =
      visual?.type === 'model'
        ? visual.owner.texturePaths
        : owner
          ? ((await Promise.resolve(context.requestModelAssets(owner)).catch(() => null))?.owners[0]
              ?.texturePaths ?? [])
          : []
    setOwnerTextureFiles([...ownerTextures])
    const block = kind === 'geometry' && !owner ? await blockShowing(context, props.path) : null
    if (!wanted()) return null
    setGeometryBlock(block)
    const state = owner ? await loadEntityState(context, owner).catch(() => null) : null
    // A load that was replaced knows nothing of the one that runs now.
    if (wanted()) setEntityResolved(true)
    return state
  }

  /** The first block that draws a geometry of the file at `path`, in any permutation. */
  async function blockShowing(context: ModelPreviewContext, path: string) {
    try {
      const { owners } = await context.requestModelAssets(path)
      const block = owners.find(owner => owner.kind === 'block')
      if (!block) return null
      const document = await readJson(context, block.path)
      return { path: block.path, identifier: blockStates(document).identifier }
    } catch {
      return null
    }
  }

  /**
   * Look again for what owns a model that is being edited, while no entity or
   * attachable is known: the index may have been cold when it opened, an owner
   * may be new, or the block that showed it may no longer do.
   */
  async function findMissingOwner() {
    const context = props.context
    if (!context) return
    const kind = modelPreviewSeedKindForPath(props.path)
    if (kind === 'block' && !blockContext()) return openBlock(true)
    if (kind !== 'geometry' || entityOwnerPath()) return
    const generation = runtimeSession.generation()
    // Setting up an entity names its owner before the index knows it: keep that one.
    const state = await restingState(
      context,
      () => runtimeSession.isCurrent(generation) && !entityOwnerPath()
    )
    if (!state || !runtimeSession.isCurrent(generation)) return
    writeEntityState(state)
    applyEntity(state)
  }

  function resizeViewer() {
    const current = viewerSnapshot()
    if (!current) {
      return
    }
    const { width, height } = canvasSize()
    current.setSize(width, height)
  }

  /**
   * Moves the canvas into `host`. The editable and read-only views use different elements for it.
   */
  function attachCanvasHost(host: HTMLElement) {
    canvasHost = host
    const canvas = untrack(canvasRef)
    if (canvas) host.replaceChildren(canvas)
    resizeObserver?.disconnect()
    resizeObserver?.observe(host)
  }

  function onResize() {
    // Resize right away so a panel opening never shows a stretched or cropped
    // frame; the trailing pass settles any drag-resize in progress.
    resizeViewer()
    resizeDebouncer ??= createTrailingDebouncer(resizeViewer, 100)
    resizeDebouncer.schedule()
  }

  onSettled(() =>
    untrack(() => {
      // Canvas is created imperatively in mountViewer — never put a <canvas> in the
      // presentation tree, where replacement would discard the WebGL context.
      void mountViewer()
      const host = canvasHost
      if (typeof ResizeObserver !== 'undefined' && host) {
        resizeObserver = new ResizeObserver(() => onResize())
        resizeObserver.observe(host)
      }
      stopColorMode = watchPreviewColorMode(syncPreviewColorMode)
      syncPreviewColorMode()
    })
  )

  // All props update at once. Compare these values, so that only a new source replaces the canvas.
  const previewContext = createMemo(() => props.context)
  const viewerSource = createMemo(
    () => [props.path, props.seedIdentifier ?? null, previewContext()] as const,
    { equals: shallowEqual }
  )
  const indexState = createMemo(
    () => [previewContext()?.revision?.(), previewContext()?.indexError?.()] as const,
    { equals: shallowEqual }
  )

  // The viewed entity may reference geometry being edited in another pane.
  // Read the event's draft directly. Waiting for the project index here loses
  // both the frame and the opportunity to patch a single cube in place.
  let serial = 0
  const onGeometryChange = viewAssetListener(change =>
    untrack(() => {
      const ctx = previewContext()
      if (!ctx || props.geometryOverride || !drawnGeometry) return
      const id = selectedGeometry()
      const entry = groupedGeometries().find(item => item.geometryId === id)
      if (!entry || !assetPathsMatch(entry.geometryPath, change.path)) return
      const request = ++serial
      if (!change.parseDraft && typeof change.content !== 'string') return
      const instance = viewerSnapshot()
      const previous = drawnGeometry
      const generation = runtimeSession.generation()
      if (!instance || previous.description?.identifier !== id) return
      void applyDraft(ctx)
      async function applyDraft(ctx: ModelPreviewContext) {
        try {
          const document = await (change.parseDraft?.() ?? ctx.parseJsonc(change.content as string))
          if (request !== serial) return
          const parent = await loadGeometryParents(ctx, document)
          if (
            request !== serial ||
            !runtimeSession.isCurrent(generation) ||
            viewerSnapshot() !== instance ||
            props.geometryOverride ||
            drawnGeometry !== previous ||
            selectedGeometry() !== id
          )
            return
          const next = geometryEntryFromValue(document, entry!.geometryId, { parent })
          if (!next || !hasPreviewableGeometry(next)) return
          const changes = geometryChanges(previous!, next)
          if (changes.length && instance!.updateGeometry(next, changes)) {
            drawnGeometry = next
            setGeometry(next)
          }
        } catch {
          // JSON is often incomplete while the user types. Keep the last valid geometry.
        }
      }
    })
  )
  createEffect(previewContext, ctx => {
    const unsubscribe = ctx?.subscribeAssetChanges?.(onGeometryChange)
    return () => {
      serial++
      unsubscribe?.()
    }
  })

  let indexReloadTimer: ReturnType<typeof setTimeout> | null = null
  onCleanup(() => {
    if (indexReloadTimer) clearTimeout(indexReloadTimer)
    persistSession()
    resizeObserver?.disconnect()
    resizeDebouncer?.cancel()
    stopColorMode?.()
    disposeAll()
  })

  createEffect(
    viewerSource,
    () =>
      untrack(() => {
        void mountViewer()
      }),
    { defer: true }
  )

  createEffect(
    indexState,
    () =>
      untrack(() => {
        // The visual editor owns its live geometry through `geometryOverride`.
        // Its overlays also advance the shared index revision, but rebuilding the
        // viewer here would discard its camera, selection, and animation state.
        // Text changes flow through the shared source resource instead.
        if (indexReloadTimer) clearTimeout(indexReloadTimer)
        indexReloadTimer = setTimeout(() => {
          indexReloadTimer = null
          // An edit pane can acquire a live override during the debounce window.
          if (props.geometryOverride) {
            void findMissingOwner()
            // What was missing may be there now, such as in a vanilla release just installed.
            if (lookedUpEarly || missing.list().length) {
              lookedUpEarly = false
              void refreshTextureFromDocument(props.textureOverride ?? null)
              applyEntity()
            }
          } else void mountViewer(selectedGeometry())
        }, 200)
      }),
    { defer: true }
  )

  /** Live editor changes keep this canvas/context and rebuild only the model meshes. */
  createEffect(
    () => props.geometryOverride,
    (next, previous) =>
      untrack(() => {
        if (next === previous) return
        if (!next) return
        // An edit draws the open geometry again, whatever the block's states chose.
        setBlockDrawsOther(false)
        // Geometry edits happen in the bind pose.
        viewerSnapshot()?.setEntityState?.(null)
        if (next === lastIncrementalGeometry) {
          lastIncrementalGeometry = null
          return
        }
        if (!viewerSnapshot()) {
          void mountViewer()
          return
        }
        const generation = runtimeSession.generation()
        void applyGeometry(next, props.textureOverride ?? null, generation)
      }),
    { defer: true }
  )

  createEffect(
    () => props.attachableContext,
    () =>
      untrack(() => {
        // Attachable descriptions can resolve after the geometry seed. Rebind the
        // existing scene so material_instance faces do not remain on the fallback
        // albedo just because the context arrived asynchronously.
        if (!props.geometryOverride) return
        if (!viewerSnapshot()) {
          pendingSceneUpdate = 'material'
          return
        }
        void applyGeometry(
          props.geometryOverride,
          props.textureOverride ?? null,
          runtimeSession.generation()
        )
      }),
    { defer: true }
  )

  createEffect(
    () => props.textureOverride,
    next =>
      untrack(() => {
        if (!props.geometryOverride) return
        setConnectedTextures(next ? [next] : [])
        setSelectedTexture(next ?? null)
        if (!viewerSnapshot()) {
          pendingSceneUpdate ??= 'texture'
          return
        }
        void applyTexture(next ?? null, runtimeSession.generation())
      }),
    { defer: true }
  )

  // Optional asset discovery can settle before the first WebGL model finishes
  // loading. Apply its latest inputs after admission instead of dropping them.
  createEffect(
    viewer,
    instance =>
      untrack(() => {
        const shown = props.geometryOverride ?? drawnGeometry
        if (!instance || !pendingSceneUpdate || !shown) return
        const pending = pendingSceneUpdate
        pendingSceneUpdate = null
        if (pending === 'material')
          void applyGeometry(
            shown,
            props.textureOverride ?? selectedTexture() ?? null,
            runtimeSession.generation()
          )
        else void applyTexture(props.textureOverride ?? null, runtimeSession.generation())
      }),
    { defer: true }
  )

  createEffect(
    () => props.coordinateOverlays,
    next => untrack(() => viewerSnapshot()?.setCoordinateOverlays?.(next ?? [])),
    { defer: true }
  )

  createEffect(
    () =>
      [
        props.editTool,
        props.editSelection,
        props.editExtraSelections,
        props.editSnap,
        props.viewportSettings,
        props.hiddenBones,
        itemDisplay.itemDisplayContext()
      ] as const,
    () => untrack(() => configureEditorControls()),
    { defer: true }
  )

  /**
   * How vanilla's and the project's materials draw, read once per index
   * revision; null while the index cannot answer, so names decide until then.
   */
  let materialCatalogCache: { revision: number; catalog: Promise<MaterialCatalog | null> } | null =
    null
  function projectMaterialCatalog(): Promise<MaterialCatalog | null> {
    const context = props.context
    if (!context?.requestMaterials) return Promise.resolve(null)
    const revision = context.revision?.() ?? 0
    if (materialCatalogCache?.revision === revision) return materialCatalogCache.catalog
    const catalog = context.requestMaterials().then(
      materials => new MaterialCatalog(materials),
      () => {
        // Ask again next time: the index may answer without a new revision.
        if (materialCatalogCache?.catalog === catalog) materialCatalogCache = null
        return null
      }
    )
    materialCatalogCache = { revision, catalog }
    return catalog
  }

  /**
   * Run the entity in the viewer: always in a preview, and in an editor only
   * while the Play dock is open, so geometry edits keep the bind pose. Pass a
   * `state` that was just written: its signal changes only with the next flush.
   */
  function applyEntity(state = entityState()) {
    const viewer = viewerSnapshot()
    if (!viewer) return
    const running = !props.geometryOverride || playing
    viewer.setClipScenario?.(clipScenario)
    viewer.setEntityState?.(running ? state : null)
    // Play runs the entity as the game does: what its clips and states fire plays too.
    if (playing && state) wireEntityEffects(viewer, state)
    // Effects preloaded for a Play about to start stay until it starts.
    else if (!preloadingEffects) releaseEntityEffects()
    if (!running) {
      viewer.setEntityRendering?.(false)
      releaseLayerAssets()
      releasePassAssets()
      restoreArtistTexture()
      return
    }
    applyScenario(viewer)
    if (!gameViewOn) {
      releaseLayerAssets()
      releasePassAssets()
      restoreArtistTexture()
    }
    viewer.setEntityRendering?.(
      gameViewOn,
      references => void applyTextureLayers(references),
      passes => void applyGeometryPasses(passes)
    )
    // Leaving the game view drops the controllers' passes, not the wearer.
    drawPasses()
  }

  /**
   * The open entity's particles and sounds, which Play and the timeline both
   * read; recreated when the project context changes or retires.
   */
  function entityEffects(): EntityEffectSet | null {
    const context = props.context
    // The editor silences the timeline as it closes, when this panel may be gone already.
    if (!context || moduleLifetime.signal.aborted) return null
    if (effectSet?.context !== context || !effectSet.set.isCurrent()) {
      effectSet?.set.dispose()
      const set = createEntityEffectSet(context, listener =>
        runWithOwner(owner, () => viewAssetListener(listener))
      )
      set.onResolved(() => reportMissing('effects', set.missing()))
      effectSet = { context, set }
    }
    const seed = entityOwnerPath()
    void effectSet.set.setOwners('entity', seed ? { paths: [seed], seed } : null)
    return effectSet.set
  }
  onCleanup(() => {
    effectSet?.set.dispose()
    effectSet = null
  })

  /** Play's layer of the effect set, attached to the viewer while Play runs. */
  let playEffects: {
    set: EntityEffectSet
    viewer: object
    state: EntityState
    loaded: Promise<void>
    detach(): void
  } | null = null
  /** Plays waiting for their effects to load (`preloadEntityEffects`). */
  let preloadingEffects = 0
  /** Detach Play's runtime and player; the loaded effects stay for the next Play. */
  function releaseEntityEffects() {
    const wired = playEffects
    playEffects = null
    wired?.detach()
  }

  function wireEntityEffects(viewer: EffectLayerViewer, state: EntityState) {
    const set = entityEffects()
    if (playEffects?.set === set && playEffects.viewer === viewer && playEffects.state === state)
      return
    if (playEffects && (playEffects.set !== set || playEffects.viewer !== viewer))
      releaseEntityEffects()
    if (!set) return
    const loaded = set.require('entity', state.definition ? entityEffectNames(state) : NO_NAMES)
    playEffects = {
      set,
      viewer,
      state,
      loaded,
      detach: playEffects?.detach ?? set.attach(viewer, 'entity')
    }
  }

  let passAssets: PreviewTextureAsset[] = []
  let passRequest = 0
  /** The render controllers' loaded passes, drawn with the wearer's. */
  let entityPasses: {
    controller: string
    geometry: GeometryEntry
    textureUrls: string[]
    material: string | null
  }[] = []
  function releasePassAssets() {
    for (const asset of passAssets) asset.release()
    passAssets = []
    entityPasses = []
    missing.report('passes', [])
  }

  type LoadedPass = {
    pass: {
      controller: string
      geometry: GeometryEntry
      textureUrls: string[]
      material: string | null
    }
    assets: PreviewTextureAsset[]
  }

  /** A pass's geometry (by identifier, project over vanilla) and its texture files, loaded. */
  async function loadPass(
    context: ModelPreviewContext,
    controller: string,
    geometryId: string,
    texturePaths: readonly (string | null | undefined)[],
    material: string | null,
    absent: MissingAsset[]
  ): Promise<LoadedPass | null> {
    const known = groupedGeometries().find(entry => entry.geometryId === geometryId)
    const path =
      known?.geometryPath ??
      (
        await context
          .requestLightningFind({
            fileType: 'geometry',
            cacheKey: 'identifier',
            matches: [geometryId]
          })
          .catch(() => [] as string[])
      )[0]
    const document = path ? await readJson(context, path) : null
    if (!document) {
      absent.push({ kind: 'geometry', name: geometryId, ...(path ? { unreadable: true } : {}) })
      return null
    }
    const parent = await loadGeometryParents(context, document).catch(() => undefined)
    const geometry = geometryEntryFromValue(document, geometryId, { parent })
    const textures = (
      await Promise.all(
        texturePaths.map(texturePath =>
          texturePath ? resolveTextureUrl(texturePath, absent) : null
        )
      )
    ).filter(texture => !!texture)
    const assets = textures.flatMap(texture => (texture.asset ? [texture.asset] : []))
    const drawn = textures.filter(texture => texture.loadedPath)
    if (!geometry || !drawn.length) {
      for (const asset of assets) asset.release()
      return null
    }
    return {
      pass: { controller, geometry, textureUrls: drawn.map(texture => texture.url), material },
      assets
    }
  }

  /** Load the geometry and texture layers of each render controller pass, then draw them. */
  async function applyGeometryPasses(passes: readonly EntityPassRequest[]) {
    const request = ++passRequest
    const context = props.context
    if (!context) return
    const absent: MissingAsset[] = []
    const loaded = await Promise.all(
      passes.map(pass =>
        loadPass(
          context,
          pass.controller,
          pass.geometry,
          pass.textures.map(reference => restingTexturePath(textureFiles(), reference)),
          pass.material,
          absent
        )
      )
    )
    const held = loaded.flatMap(entry => entry?.assets ?? [])
    if (request !== passRequest || !viewerSnapshot()) {
      for (const asset of held) asset.release()
      return
    }
    releasePassAssets()
    reportMissing('passes', absent)
    passAssets = held
    entityPasses = loaded.flatMap(entry => (entry ? [entry.pass] : []))
    drawPasses()
  }

  /** The render controllers' passes, the wearer and a block's neighbours when they are shown. */
  function drawPasses() {
    const wearer = wearerPass()
    viewerSnapshot()?.setGeometryPasses?.([
      ...entityPasses,
      ...(wearer ? [wearer.pass] : []),
      ...neighbourPasses
    ])
  }

  /** The block as last resolved: its geometry, culling rules and default material. */
  let blockShape: {
    geometry: GeometryEntry
    rules: CullingRule[]
    texture: string | null
    material: string | null
  } | null = null
  let neighbourPasses: (LoadedPass['pass'] & { offset: [number, number, number] })[] = []
  let neighbourAsset: PreviewTextureAsset | null = null

  /**
   * Fill the 3×3×3 stage around the block with `kind`, the block and its
   * copies drawn with the faces its culling rules hide against that
   * neighbour, as the game culls them.
   */
  async function showNeighbourhood(kind: NeighbourKind) {
    const context = props.context
    const shape = blockShape
    neighbourAsset?.release()
    neighbourAsset = null
    neighbourPasses = []
    missing.report('neighbours', [])
    if (!context || !shape) return drawPasses()
    const generation = runtimeSession.generation()
    const vanilla = kind === 'stone' || kind === 'glass' ? VANILLA_NEIGHBOURS[kind] : null
    const selfOpaque = shape.material === 'entity'
    const neighbour =
      kind === 'none'
        ? null
        : vanilla
          ? { opaque: vanilla.opaque, same: false }
          : { opaque: selfOpaque, same: true }
    const culled = cullBlockGeometry(shape.geometry, shape.rules, neighbour)
    setCullingReport(neighbour ? { culled: culled.culled, skipped: culled.skipped } : null)
    await applyGeometry(culled.geometry, shape.texture, generation)
    if (!runtimeSession.isCurrent(generation) || kind === 'none') return drawPasses()
    const texturePath = vanilla
      ? ((
          await Promise.resolve(context.requestTextureFiles?.([vanilla.texture]) ?? [null]).catch(
            () => [null]
          )
        )[0] ?? null)
      : shape.texture
    const texture = await resolveTextureUrl(texturePath)
    if (runtimeSession.isCurrent(generation) && vanilla && !texture.loadedPath)
      reportMissing('neighbours', [missingTexture(vanilla.texture)])
    if (!runtimeSession.isCurrent(generation) || !texture.loadedPath) {
      texture.asset?.release()
      return drawPasses()
    }
    neighbourAsset = texture.asset
    const geometry = vanilla ? fullBlockGeometry() : culled.geometry
    const cells: [number, number, number][] = []
    for (const y of [-1, 0, 1])
      for (const x of [-1, 0, 1])
        for (const z of [-1, 0, 1]) if (x || y || z) cells.push([x * 16, y * 16, z * 16])
    neighbourPasses = cells.map(offset => ({
      controller: `#neighbour:${offset.join(',')}`,
      geometry,
      textureUrls: [texture.url],
      material: vanilla ? vanilla.material : shape.material,
      offset
    }))
    drawPasses()
  }

  /** The block's culling rules (`minecraft:geometry`'s `culling`), or none. */
  async function loadCullingRules(
    context: ModelPreviewContext,
    components: Record<string, unknown> | null
  ): Promise<CullingRule[]> {
    const geometry = components?.['minecraft:geometry']
    const id =
      geometry && typeof geometry === 'object' ? (geometry as { culling?: unknown }).culling : null
    if (typeof id !== 'string') return []
    const [path] = await context
      .requestLightningFind({ fileType: 'blockCulling', cacheKey: 'identifier', matches: [id] })
      .catch(() => [] as string[])
    if (!path) return []
    const document = await readJson(context, path)
    return cullingRules(document)
  }

  /**
   * Show an attachable on a player (vanilla `geometry.humanoid.custom` in
   * Steve's skin), posed by the attachable's bones of the same names, as
   * the game mounts it.
   */
  async function setWearerShown(shown: boolean) {
    const context = props.context
    wearerPass()?.assets.forEach(asset => asset.release())
    setWearerPass(null)
    missing.report('wearer', [])
    if (shown && context) {
      const absent: MissingAsset[] = []
      const [skin] = await Promise.resolve(
        context.requestTextureFiles?.([WEARER_SKIN]) ?? [null]
      ).catch(() => [null])
      const loaded = await loadPass(
        context,
        WEARER_PASS,
        WEARER_GEOMETRY,
        [skin ?? WEARER_SKIN],
        'entity_alphatest',
        absent
      )
      if (wearerPass()) loaded?.assets.forEach(asset => asset.release())
      else {
        setWearerPass(loaded)
        reportMissing('wearer', absent)
      }
    }
    drawPasses()
  }

  /** Assets of the texture layers drawn over the base, held while they are drawn. */
  let layerAssets: PreviewTextureAsset[] = []
  let layerRequest = 0
  function releaseLayerAssets() {
    // A load still in flight is no longer wanted.
    layerRequest++
    for (const asset of layerAssets) asset.release()
    layerAssets = []
    missing.report('layers', [])
  }

  /**
   * The render controllers' texture layers: the bottom one becomes the
   * selected texture, the others are loaded and drawn over it.
   */
  async function applyTextureLayers(
    references: readonly string[],
    hidden: ReadonlySet<string> = untrack(hiddenLayers)
  ) {
    const request = ++layerRequest
    writeTextureLayers([...references])
    const paths = references.map(reference => restingTexturePath(textureFiles(), reference))
    const base = paths[0]
    const editing = !!props.geometryOverride
    // A preview follows the controller's texture; the studio keeps the artist's and only draws it.
    if (!editing && base && base !== selectedTexture()) setSelectedTexture(base)
    const drawBase = editing && !!base && base !== selectedTexture()
    // Layers the artist hid in Paint are left out; the bottom one is the base texture.
    const absent: MissingAsset[] = []
    const [baseEntry, ...resolved] = await Promise.all([
      drawBase ? resolveTextureUrl(base, absent) : Promise.resolve(null),
      ...paths
        .slice(1)
        .map((path, index) =>
          path && !hidden.has(references[index + 1]!)
            ? resolveTextureUrl(path, absent)
            : Promise.resolve(null)
        )
    ])
    const held = [baseEntry, ...resolved].flatMap(entry => (entry?.asset ? [entry.asset] : []))
    if (request !== layerRequest || !viewerSnapshot()) {
      for (const asset of held) asset.release()
      return
    }
    const model = viewerSnapshot()?.getModel?.()
    if (baseEntry?.loadedPath && model?.setTexture) {
      await model.setTexture(baseEntry.url)
      drawingGameBase = true
    } else if (drawingGameBase && !drawBase) restoreArtistTexture()
    if (request !== layerRequest) {
      for (const asset of held) asset.release()
      return
    }
    releaseLayerAssets()
    reportMissing('layers', absent)
    layerAssets = held
    viewerSnapshot()?.setTextureLayers?.(
      resolved.flatMap(entry => (entry && entry.loadedPath ? [entry.url] : []))
    )
  }

  /** Whether the studio draws a render controller's base texture over the artist's. */
  let drawingGameBase = false
  /** Put the texture the artist edits back on the model, after the game view drew another. */
  function restoreArtistTexture() {
    if (!drawingGameBase) return
    drawingGameBase = false
    const current = selectedTexture() ?? props.textureOverride ?? null
    void applyTexture(current, runtimeSession.generation()).catch(() => undefined)
  }

  /** Counts how often the block was drawn as resolved, so opening it does not undo a later draw. */
  let blockDraws = 0

  /** The model and materials the block's permutations pick for `values`, published for the panels. */
  async function resolveBlockLook(
    values: Record<string, BlockStateValue>,
    isCurrent: () => boolean
  ) {
    const context = props.context
    const block = blockDefinition()
    if (!context || !block) return null
    const { library } = await loadWorldBlockLibrary(context)
    if (!isCurrent()) return null
    setBlockLibrary(library)
    const placed = { name: block.identifier, states: values, version: 0 }
    setBlockPermutations(matchBlockPermutations(placed, library))
    const model = resolveCustomBlockModel(placed, library, untrack(blockVisual))
    if (!model) return null
    const references = [
      ...new Set(Object.values(model.materials).map(material => material.texture))
    ]
    const files = await Promise.resolve(context.requestTextureFiles?.(references) ?? null).catch(
      () => null
    )
    if (!isCurrent()) return null
    reportMissing(
      'block',
      files ? references.filter((_, index) => !files[index]).map(path => missingTexture(path)) : []
    )
    const textureFiles = Object.fromEntries(
      references.flatMap((reference, index) =>
        files?.[index] ? [[reference, files[index]] as const] : []
      )
    )
    setBlockTextureFiles(textureFiles)
    const materials = blockPreviewContext(block.identifier, model, textureFiles)
    setBlockContext(materials)
    return { context, library, placed, model, materials }
  }

  /**
   * Read the block as it opens and draw its materials on the model shown:
   * the same textures, render methods and shading an edit of the block draws.
   * `keep` holds on to the states already chosen.
   */
  async function openBlock(keep = false) {
    const generation = runtimeSession.generation()
    const draws = blockDraws
    await loadBlockDefinition(keep)
    const isCurrent = () => runtimeSession.isCurrent(generation) && draws === blockDraws
    if (!isCurrent()) return
    const look = await resolveBlockLook(untrack(blockStateValues), isCurrent).catch(() => null)
    // A model still loading reads the materials when it is drawn.
    if (!look || !drawnGeometry) return
    if (!viewerSnapshot()) pendingSceneUpdate = 'material'
    else
      await applyGeometry(
        drawnGeometry,
        props.textureOverride ?? selectedTexture() ?? null,
        generation
      )
  }

  /**
   * Draw the block with the model its permutations pick for `values`, its
   * material instances' textures and render methods.
   */
  async function applyBlockState(values: Record<string, BlockStateValue>) {
    blockDraws++
    const generation = runtimeSession.generation()
    const look = await resolveBlockLook(values, () => runtimeSession.isCurrent(generation))
    if (!look) return
    const { context, library, placed, model, materials: blockMaterials } = look
    const texture =
      blockMaterials.materialTexturePaths?.default ??
      Object.values(blockMaterials.materialTexturePaths ?? {})[0] ??
      null
    const rules = await loadCullingRules(context, resolvedBlockComponents(placed, library))
    if (!runtimeSession.isCurrent(generation)) return
    blockShape = {
      geometry: model.geometry as GeometryEntry,
      rules,
      texture,
      material: blockMaterials.materials?.default ? String(blockMaterials.materials.default) : null
    }
    setLoadedFormat(model.geometryFormat ?? null)
    setBlockDrawsOther(
      !!props.geometryOverride &&
        model.geometry.description?.identifier !== props.geometryOverride.description?.identifier
    )
    if (untrack(neighbourhood) !== 'none') await showNeighbourhood(untrack(neighbourhood))
    else await applyGeometry(model.geometry as GeometryEntry, texture, generation)
  }

  async function controllerPath(context: ModelPreviewContext, id: string, fileType: string) {
    const paths = await context.requestLightningFind({
      fileType,
      cacheKey: 'identifier',
      matches: [id]
    })
    return paths[0] ?? null
  }

  /**
   * Rename an effect's short name in the entity and wherever its clips and
   * animation controllers fire it. Refused when a vanilla definition, or one
   * another entity also uses, fires it: those would keep the old name.
   */
  async function renameEffect(
    kind: EffectKind,
    from: string,
    to: string,
    current: () => boolean
  ): Promise<string | null> {
    const context = props.context
    const owner = entityOwnerPath()
    if (!context?.writeText || !owner) return 'Nothing to rename here.'
    const track = kind === 'particle' ? 'particle_effects' : 'sound_effects'
    try {
      const entity = { path: owner, text: await context.readText(owner) }
      const ids = shortNameUsers(entity, kind)
      const files = new Map<string, FileText>()
      const users = new Set<string>()
      for (const id of ids) {
        const controller = id.startsWith('controller.')
        const path = await controllerPath(
          context,
          id,
          controller ? 'clientAnimationController' : 'clientAnimation'
        )
        if (!path) continue
        const file = files.get(path) ?? { path, text: await context.readText(path) }
        const root = jsoncNodeValue(
          new Jsonc(file.text),
          controller ? '/animation_controllers' : '/animations'
        )
        const definition = (root as Record<string, unknown> | undefined)?.[id]
        if (!firesEffect(definition, track, from)) continue
        if (path.startsWith('__vanilla__/'))
          return `Vanilla's ${id} fires ${from}; renaming it would leave that one firing the old name.`
        const others = (
          await context.requestLightningFindMultiple({
            fileTypes: ['clientEntity', 'attachable'],
            cacheKey: 'animationIdentifier',
            matches: [id],
            fetchAll: true
          })
        ).filter(user => user !== owner)
        if (others.length)
          return `${id} fires ${from} and is also used by ${others.join(', ')}; renaming would change them too.`
        files.set(path, file)
        users.add(id)
      }
      const changes = renameShortName(entity, [...files.values()], kind, from, to, users)
      if (!changes) return `"${to}" cannot replace "${from}" here.`
      if (!current()) return 'Project language analysis is not ready.'
      await fileHistory.writeAll(changes)
      await exposed.reloadEntity()
      return null
    } catch (cause) {
      return cause instanceof Error ? cause.message : String(cause)
    }
  }

  /** The language service's rename of a short name, from its declaration in the owner. */
  async function shortNameRenamePlan(
    context: ModelPreviewContext,
    owner: string,
    kind: Exclude<ShortNameKind, EffectKind>,
    from: string,
    to: string
  ) {
    const text = await context.readText(owner)
    const file = new Jsonc(text)
    const declared = {
      animation: 'animations',
      texture: 'textures',
      geometry: 'geometry',
      material: 'materials'
    }[kind]
    const key = ['minecraft:client_entity', 'minecraft:attachable']
      .map(root =>
        jsoncNodeLocation(
          file,
          childPointer(
            childPointer(childPointer(childPointer('', root), 'description'), declared),
            from
          )
        )
      )
      .find(location => location?.keyEnd !== undefined)?.start
    if (key === undefined) return null
    // Inside the key, past its opening quote.
    const offset = key + 1
    const before = text.slice(0, offset)
    const line = before.split('\n').length - 1
    const character = offset - (before.lastIndexOf('\n') + 1)
    const changes = await context.requestRenamePlan!(owner, { line, character }, to)
    return changes.flatMap(change =>
      change.expectedSource === null
        ? []
        : [{ path: change.path, before: change.expectedSource, after: change.source }]
    )
  }

  /**
   * A block file's declared states, read when its preview mounts and again
   * after the studio writes it (`keep` the chosen values that still fit).
   */
  async function loadBlockDefinition(keep = false) {
    const context = props.context
    if (!context || modelPreviewSeedKindForPath(props.path) !== 'block') return
    const document = await readJson(context, props.path)
    const declared = blockStates(document)
    if (!declared.identifier) return
    setBlockDocument(document)
    setBlockDefinition({ identifier: declared.identifier, states: declared.states })
    const values = defaultBlockStateValues(declared.states)
    if (keep)
      for (const state of declared.states) {
        const chosen = untrack(blockStateValues)[state.name]
        if (chosen !== undefined && state.values.includes(chosen)) values[state.name] = chosen
      }
    writeBlockStateValues(values)
  }

  /** Read the block file again and redraw it, keeping the chosen states and look. */
  async function reloadBlock() {
    loadedFilesRevision = untrack(entityFilesRevision)
    await loadBlockDefinition(true)
    await applyBlockState(untrack(blockStateValues))
  }

  /** Load what owns the model again after its file changed: the block, or the entity. */
  async function reloadOwner() {
    if (modelPreviewSeedKindForPath(props.path) === 'block') await reloadBlock()
    else await exposed.reloadEntity()
  }

  /**
   * Change a project file the studio edits: `change` gets its text as it is
   * now and returns the new text, or null when the change does not fit
   * (`what` names the file in that message). One undo step, then `reload`.
   * Returns why it could not, or null.
   */
  async function editProjectFile(
    path: string,
    change: (file: Jsonc) => Jsonc | null,
    what: string,
    reload: () => Promise<void>
  ): Promise<string | null> {
    const context = props.context
    if (!context?.writeText) return 'This preview cannot change files.'
    try {
      const text = await context.readText(path)
      const next = editJsonc(text, change)
      if (next === null) return `That change does not fit ${what} as it is now.`
      if (next === text) return null
      await fileHistory.write(path, next)
      await reload()
      return null
    } catch (cause) {
      return cause instanceof Error ? cause.message : String(cause)
    }
  }

  const setup = createSetupCommands({
    path: () => props.path,
    context: () => props.context,
    geometryId: () => geometry()?.description?.identifier,
    entityState,
    entityOwnerPath,
    setEntityOwnerPath,
    ownerTextureFiles,
    setOwnerTextureFiles,
    fileHistory,
    readOwnText,
    ownFileExists,
    reloadEntity: () => exposed.reloadEntity(),
    reloadBlock,
    reloadOwner,
    editEntity: change => exposed.editEntity(change),
    renderControllerToEdit: id => exposed.renderControllerToEdit(id)
  })

  const exposed = {
    ...itemDisplay,
    heldBytes: () => untrack(runtimeSession.current)?.heldBytes() ?? 0,
    /** A block's declared states, or none for other files. */
    /** The texture layers drawn now (as the definition names them), bottom first. */
    textureLayers: () => textureLayers(),
    hiddenLayers: () => hiddenLayers(),
    /** Leave a layer out of the drawing (Paint's layer stack); the base layer always draws. */
    setLayerHidden: (reference: string, hidden: boolean) => {
      const next = new Set(hiddenLayers())
      if (hidden) next.add(reference)
      else next.delete(reference)
      setHiddenLayers(next)
      void applyTextureLayers(untrack(textureLayers), next)
    },
    /** The brush painting on the model, or null. */
    brush: () => brush(),
    setBrush: (next: { color: Rgba; size: number } | null) => {
      writeBrush(next)
      if (!next) void paint.end()
    },
    canPaint: () => {
      const path = liveTexture()?.path
      return !!props.files && !!path && paintablePath(path)
    },
    /**
     * Change a PNG texture's pixels (moving paint with UVs, a UV template):
     * `change` gets its pixels and pixels per geometry texel and returns the
     * new pixels, or null to leave it. `texelWidth` is the texture width the
     * change's texels are measured in (the geometry's, unless an edit just
     * changed it). One undo step; an error message, or null.
     */
    editTexture: async (
      path: string,
      change: (image: ImageData, scale: number) => ImageData | null,
      texelWidth?: number
    ): Promise<string | null> => {
      if (!props.files || !paintablePath(path))
        return 'Only PNG textures in the project can change here.'
      let next: ImageData | null = null
      try {
        await fileHistory.editTexture(path, image => {
          const width = texelWidth || Number(geometry()?.description?.texture_width) || image.width
          return (next = change(image, image.width / width))
        })
      } catch (cause) {
        return cause instanceof Error ? cause.message : String(cause)
      }
      if (!next) return null
      if (liveTexture()?.path === path) viewerSnapshot()?.getModel?.()?.setTextureImage?.(next)
      return null
    },
    /** What fills the stage around the block, and what its culling rules hid there. */
    neighbourhood: () => neighbourhood(),
    cullingReport: () => cullingReport(),
    setNeighbourhood: async (kind: NeighbourKind) => {
      writeNeighbourhood(kind)
      await showNeighbourhood(kind)
    },
    /** Whether the studio shows an attachable, which a wearer can carry. */
    isAttachable: () => {
      const owner = entityOwnerPath()
      return !!owner && modelPreviewSeedKindForPath(owner) === 'attachable'
    },
    wearerShown: () => wearerPass() !== null,
    setWearerShown,
    blockStates: (): BlockStateDefinition[] => blockDefinition()?.states ?? [],
    blockStateValues: () => blockStateValues(),
    /** The block's permutations under the chosen states, in file order. */
    blockPermutations: () => blockPermutations(),
    setBlockStateValues: async (values: Record<string, BlockStateValue>) => {
      writeBlockStateValues(values)
      await applyBlockState(values)
    },
    /** The block file as parsed, or null for other files. */
    blockDocument: () => blockDocument(),
    /** The block's file, when the studio may change it. */
    blockFile: () =>
      blockDefinition() && props.context?.writeText && !props.path.startsWith('__vanilla__/')
        ? props.path
        : null,
    /** Which look of the block the stage draws: placed, as an item, or inside another block. */
    blockVisual: () => blockVisual(),
    /** Draw the block's look as the game resolves it, under the chosen states. */
    setBlockVisual: async (kind: BlockVisualKind) => {
      writeBlockVisual(kind)
      await applyBlockState(untrack(blockStateValues))
    },
    /** A condition on the block's states as they are chosen now, or null when it does not evaluate. */
    evaluateBlock: (expression: string | boolean | null | undefined): boolean | null =>
      blockConditionHolds(expression, {
        name: blockDefinition()?.identifier ?? '',
        states: blockStateValues(),
        version: 0
      }),
    /** Terrain texture short names to the references (`textures/blocks/lamp`) they name, not files. */
    terrainTextures: (): Record<string, string> => blockLibrary()?.textures ?? {},
    /** The image file of a terrain texture the drawn block uses, or null. */
    terrainTextureFile: (name: string): string | null => {
      const reference = terrainReference(name, blockLibrary()?.textures ?? {})
      return blockTextureFiles()[reference] ?? null
    },
    /**
     * The material instances the stage draws, by the names faces use; null
     * while a block's are not known yet.
     */
    drawnMaterialInstances: (): string[] | null => {
      const materials =
        props.attachableContext ??
        blockContext() ??
        groupedGeometries().find(entry => entry.geometryId === selectedGeometry())
          ?.attachableContext
      if (materials)
        return [
          ...new Set([
            ...Object.keys(materials.materials),
            ...Object.keys(materials.materialTexturePaths ?? {})
          ])
        ]
      return modelPreviewSeedKindForPath(props.path) === 'block' ? null : []
    },
    /** The block that shows the open geometry file, when no entity or attachable does. */
    geometryBlock: () => geometryBlock(),
    /** Geometry identifiers a block can draw: the library's and the two built-in shapes. */
    blockGeometries: (): string[] => [
      'minecraft:geometry.full_block',
      'minecraft:geometry.cross',
      ...Object.keys(blockLibrary()?.geometries ?? {}).sort()
    ],
    /**
     * Change the block's file: one undo step; the block is read and drawn
     * again. Returns why it could not, or null.
     */
    editBlock: async (change: (file: Jsonc) => Jsonc | null): Promise<string | null> => {
      const file = exposed.blockFile()
      if (!file) return 'This block cannot change here.'
      return editProjectFile(file, change, 'the block file', reloadBlock)
    },
    /** The entity the Play dock runs: its definition and clips, or null. */
    entity: () => entityState(),
    /** Whether the studio knows by now if an entity shows this model. */
    entityResolved: () => entityResolved(),
    scenarioValues: () => scenarioValues(),
    setScenarioValues: (values: ScenarioValues, tracks: Record<string, DriveTrack> = {}) =>
      changeScenario(values, tracks, scenario.variables),
    /** Variables the scenario holds at a value, by name. */
    scenarioVariables: () => scenarioVariables(),
    /** Change the whole scenario: queries, tracks and held variables. */
    setScenario: (next: Omit<SavedScenario, 'name'>) =>
      changeScenario(next.values, next.tracks ?? {}, next.variables ?? {}),
    /** Queries the scenario drives over time, by name. */
    scenarioTracks: () => scenarioTracks(),
    /** The project's saved scenarios (`salp/scenarios.json`); empty when there are none. */
    loadScenarioFile: () => loadScenarioFile(props.context),
    /** The client entity or attachable file the entity is defined in, or null. */
    entityOwnerPath: () => entityOwnerPath(),
    /** Texture files the entity's owner binds, default first. */
    entityTextureFiles: () => textureFiles(),
    /** The file declaring a controller (an animation controller by default), or null. */
    controllerFile: async (
      id: string,
      fileType:
        | 'clientAnimationController'
        | 'renderController'
        | 'clientAnimation'
        | 'particle'
        | 'soundDefinition' = 'clientAnimationController'
    ): Promise<string | null> => {
      const context = props.context
      if (!context) return null
      return controllerPath(context, id, fileType).catch(() => null)
    },
    readProjectText: (path: string): Promise<string> =>
      props.context ? props.context.readText(path) : Promise.reject(new Error('No project')),
    /** Whether project files can be written from the studio. */
    canWriteProject: () => !!props.files && !!props.context?.writeText,
    /** Change a project file the studio edits: one undo step, saved with the tab. */
    writeProjectText: fileHistory.write,
    /**
     * Rewrite a file the studio keeps beside the project, such as graph
     * layouts; it may not exist yet. Saved with the tab, but not undone.
     */
    updateProjectSidecar: async (path: string, update: (text: string) => string) => {
      const document = props.files?.open(path)
      if (!document) throw new Error('This preview cannot change project files.')
      await document.flush?.()
      const transaction = document.createTransaction()
      transaction.rewrites.add(document)
      if (!(await document.edit(() => update(document.snapshot().source), { transaction })))
        throw new Error(`${path} could not be changed.`)
    },
    /** Changes with every edit, save and revert of the files this tab edits. */
    filesRevision: () => props.files?.linkedRevision() ?? 0,
    /**
     * Rename one of the entity's short names in the entity and the controllers
     * it uses, as one undo step. Refused with a reason when a controller is
     * shared with another entity, the name is taken or a file cannot take it.
     */
    renameShortName: async (
      kind: ShortNameKind,
      from: string,
      to: string
    ): Promise<string | null> => {
      const context = props.context
      const owner = entityOwnerPath()
      const revision = context?.revision?.()
      const current = () =>
        props.context === context &&
        entityOwnerPath() === owner &&
        context?.indexReady?.() !== false &&
        context?.revision?.() === revision
      if (!current()) return 'Project language analysis is not ready.'
      if (isEffectKind(kind)) return renameEffect(kind, from, to, current)
      // Only the local animation rename accepts dots in a short name.
      const dottedAnimation = kind === 'animation' && to.includes('.')
      if (context?.requestRenamePlan && owner && !dottedAnimation) {
        try {
          const changes = await shortNameRenamePlan(context, owner, kind, from, to)
          if (!changes?.length) return `"${to}" cannot replace "${from}" here.`
          if (!current()) return 'Project language analysis is not ready.'
          await fileHistory.writeAll(changes)
          await exposed.reloadEntity()
          return null
        } catch (cause) {
          return cause instanceof Error ? cause.message : String(cause)
        }
      }
      if (!context?.writeText || !owner) return 'Nothing to rename here.'
      const fileType = kind === 'animation' ? 'clientAnimationController' : 'renderController'
      const ownerKey = kind === 'animation' ? 'animationIdentifier' : 'renderControllerIdentifier'
      try {
        const read = async (path: string): Promise<FileText> => ({
          path,
          text: await context.readText(path)
        })
        const entity = await read(owner)
        const ids = shortNameUsers(entity, kind)
        const paths = new Set<string>()
        for (const id of ids) {
          const users = await context.requestLightningFindMultiple({
            fileTypes: ['clientEntity', 'attachable'],
            cacheKey: ownerKey,
            matches: [id],
            fetchAll: true
          })

          const others = users.filter(path => path !== owner)
          if (others.length)
            return `${id} is also used by ${others.join(', ')}; rename there would change them too.`
          const path = await controllerPath(context, id, fileType)
          if (path && !path.startsWith('__vanilla__/')) paths.add(path)
        }
        const changes = renameShortName(
          entity,
          await Promise.all([...paths].map(read)),
          kind,
          from,
          to
        )
        if (!changes) return `"${to}" cannot replace "${from}" here.`
        if (!current()) return 'Project language analysis is not ready.'
        await fileHistory.writeAll(changes)
        await exposed.reloadEntity()
        return null
      } catch (cause) {
        return cause instanceof Error ? cause.message : String(cause)
      }
    },
    /** How a material draws (blend, sides, glow, layers), from the project's and vanilla's `.material` files. */
    materialTraits: async (name: string): Promise<MaterialTraits> =>
      ((await projectMaterialCatalog()) ?? new MaterialCatalog()).traits(name),
    /**
     * Every material an entity may use, as the editor offers them: vanilla's
     * and the ones the project's `.material` files declare.
     */
    materialNames: async (): Promise<string[]> =>
      (await props.context?.requestSchemaValues?.(MATERIAL_REFERENCE)) ?? [],
    /** Whether the project index answers, so lists it backs (`identifiersOf`, `materialNames`) load again once it does. */
    projectIndexReady: (): boolean => props.context?.indexReady?.() ?? true,
    /**
     * Change the entity's file: `change` gets its text as it is now and
     * returns the new text, or null when the change does not fit. One undo
     * step; the entity reloads. Returns why it could not, or null.
     */
    editEntity: async (change: (file: Jsonc) => Jsonc | null): Promise<string | null> => {
      const owner = entityOwnerPath()
      if (!owner) return 'No entity file to change.'
      return editProjectFile(owner, change, 'the entity file', exposed.reloadEntity)
    },

    /**
     * Name a clip in the entity, so Parts lists it and its scripts can play
     * it; `name` gets a number when taken. Returns why it could not, or null.
     */
    nameClip: async (clipId: string, name: string): Promise<string | null> => {
      const context = props.context
      const owner = entityOwnerPath()
      if (!context?.writeText || !owner) return 'No entity to name the clip in.'
      try {
        const text = await context.readText(owner)
        const named = nameClipEdit({ path: owner, text }, clipId, name)
        if ('error' in named) return named.error
        if (named.text !== text) {
          await fileHistory.write(owner, named.text)
          await exposed.reloadEntity()
        }
        return null
      } catch (cause) {
        return cause instanceof Error ? cause.message : String(cause)
      }
    },
    /**
     * Forget a deleted clip in the entity (its short names and the scripts
     * that start it). Returns a note for the artist, such as a controller
     * that still names it, or null.
     */
    unnameClip: async (clipId: string): Promise<string | null> => {
      const context = props.context
      const owner = entityOwnerPath()
      if (!context?.writeText || !owner) return null
      try {
        const text = await context.readText(owner)
        const result = unnameClipEdit({ path: owner, text }, clipId)
        if ('error' in result) return result.error
        if (result.text === text) return null
        const controllers = entityState()?.definition?.controllers ?? {}
        const users = Object.entries(controllers)
          .filter(([, controller]) => {
            const states = (controller as { states?: Record<string, { animations?: unknown }> })
              .states
            // A state's animations: names, or `{ name: weight }` objects.
            const played = (animations: unknown) =>
              (Array.isArray(animations) ? animations : []).flatMap(entry =>
                typeof entry === 'string'
                  ? [entry]
                  : entry && typeof entry === 'object'
                    ? Object.keys(entry)
                    : []
              )
            return Object.values(states ?? {}).some(state =>
              played(state.animations).some(name => result.names.includes(name))
            )
          })
          .map(([id]) => id)
        await fileHistory.write(owner, result.text)
        await exposed.reloadEntity()
        return users.length
          ? `${users.join(', ')} still ${users.length === 1 ? 'plays' : 'play'} ${result.names.join(', ')}.`
          : null
      } catch (cause) {
        return cause instanceof Error ? cause.message : String(cause)
      }
    },
    /**
     * The file of a render controller the studio may change for this entity,
     * and the other entities and attachables that use it (an edit changes
     * them too). A vanilla controller cannot change; it can be duplicated.
     */
    renderControllerToEdit: async (
      id: string
    ): Promise<{ path: string; users: string[] } | { error: string }> => {
      const context = props.context
      const owner = entityOwnerPath()
      if (!context?.writeText || !owner) return { error: 'This preview cannot change files.' }
      const path = await exposed.controllerFile(id, 'renderController')
      if (!path) return { error: `No file declares ${id}.` }
      if (path.startsWith('__vanilla__/'))
        return { error: `Vanilla controller. Duplicate it to edit.` }
      const users = await context
        .requestLightningFindMultiple({
          fileTypes: ['clientEntity', 'attachable'],
          cacheKey: 'renderControllerIdentifier',
          matches: [id],
          fetchAll: true
        })
        .catch(() => [] as string[])
      return { path, users: [...new Set(users)].filter(user => user !== owner).sort() }
    },
    /**
     * Change a render controller's file: `change` gets its text as it is now
     * and returns the new text, or null when the change does not fit. One
     * undo step; the entity reloads. Returns why it could not, or null.
     */
    editRenderController: async (
      id: string,
      change: (file: Jsonc) => Jsonc | null
    ): Promise<string | null> => {
      const target = await exposed.renderControllerToEdit(id).catch((cause: unknown) => ({
        error: cause instanceof Error ? cause.message : String(cause)
      }))
      if ('error' in target) return target.error
      return editProjectFile(target.path, change, 'the controller', exposed.reloadEntity)
    },

    /**
     * Give the entity its own copy of a render controller: the copy goes
     * beside the original when the project has it, otherwise into the
     * entity's own controller file, and the entity draws the copy in its
     * place. One undo step. Returns the copy's identifier, or why not.
     */
    duplicateRenderController: async (id: string): Promise<{ id: string } | { error: string }> => {
      const context = props.context
      const owner = entityOwnerPath()
      const definition = entityState()?.definition
      if (!context?.writeText || !owner || !definition)
        return { error: 'This preview cannot change files.' }
      try {
        const description = definition.description as { identifier?: unknown } | undefined
        const identifier =
          typeof description?.identifier === 'string' ? description.identifier : 'entity'
        const [entityText, found] = await Promise.all([
          context.readText(owner),
          exposed.controllerFile(id, 'renderController')
        ])
        const original =
          found && !found.startsWith('__vanilla__/')
            ? { path: found, text: await context.readText(found) }
            : null
        const targetPath = renderControllerCopyPath(
          owner,
          identifier,
          context.packRoots?.().resourcePack
        )
        const targetText = original
          ? null
          : await readOwnText(context, targetPath).catch(() => null)
        const taken = new Set(Object.keys(definition.renderControllers ?? {}))
        let to = renderControllerCopyId(id, identifier, candidate => taken.has(candidate))
        while (await exposed.controllerFile(to, 'renderController')) {
          taken.add(to)
          to = renderControllerCopyId(id, identifier, candidate => taken.has(candidate))
        }
        const placed = placeRenderControllerCopy({
          from: id,
          to,
          controller: definition.renderControllers?.[id],
          original,
          target: { path: targetPath, text: targetText }
        })
        const entityAfter = editJsonc(entityText, file => switchRenderControllerEdit(file, id, to))
        if (!placed || !entityAfter) return { error: `${id} cannot be copied for this entity.` }
        await fileHistory.writeAll([
          { path: owner, before: entityText, after: entityAfter },
          { path: placed.path, before: placed.before, after: placed.after }
        ])
        await exposed.reloadEntity()
        return { id: to }
      } catch (cause) {
        return { error: cause instanceof Error ? cause.message : String(cause) }
      }
    },
    ...setup,
    playSound: sounds.play,
    playingSound: sounds.playing,
    stopSound: sounds.stop,
    canUndoFileEdit: fileHistory.canUndo,
    canRedoFileEdit: fileHistory.canRedo,
    /** Undo the last studio file edit, unless the file changed since (then say so). */
    undoFileEdit: () => stepFiles(true),
    redoFileEdit: () => stepFiles(false),
    /** Why the last file edit, undo or redo did not run, until the next one. */
    fileEditNotice: () => fileEditNotice(),
    /** Load the entity again after its files changed, keeping the scenario and game view. */
    reloadEntity: async () => {
      const context = props.context
      if (!context) return
      loadedFilesRevision = untrack(entityFilesRevision)
      const generation = runtimeSession.generation()
      const known = entityOwnerPath()
      const knownTextures = ownerTextureFiles()
      let state = await restingState(context)
      // Just after the studio writes the entity, the index may not know it yet: keep its owner,
      // while its file is still there (undoing the setup removes it).
      if (!state && known) {
        const exists = await ownFileExists(context, known)
        if (exists) {
          setEntityOwnerPath(known)
          setOwnerTextureFiles(knownTextures)
          state = await loadEntityState(context, known).catch(() => null)
        }
      }
      if (!runtimeSession.isCurrent(generation)) return
      writeEntityState(state)
      applyEntity(state)
    },
    /** Whether scenarios can be saved to the project. */
    canSaveScenarios: () => !!props.context?.writeText,
    /** Change one entity's saved scenarios in the file as it is now. */
    updateScenarioFile: (owner: string, change: (file: ScenarioFile) => ScenarioFile) =>
      updateScenarioFile(props.context, owner, change),
    /** Whether the viewer draws the render controllers' parts, materials, tints and texture. */
    setGameView: (enabled: boolean) => {
      gameViewOn = enabled
      applyEntity()
    },
    /**
     * A panel that runs the entity (Play, Logic) opened or closed: an editor
     * runs the entity only while one of them is open.
     */
    setPlayActive: (active: boolean) => {
      playUsers = Math.max(0, playUsers + (active ? 1 : -1))
      if (playing === playUsers > 0) return
      playing = playUsers > 0
      applyEntity()
    },
    /**
     * Load the particles and sounds the entity fires before Play starts, so
     * the state it starts in fires them too. Resolves once they loaded, or
     * failed to, and after `timeoutMs` at most: a slow lookup never blocks Play.
     */
    preloadEntityEffects: async (timeoutMs = 8000): Promise<void> => {
      const viewer = viewerSnapshot()
      const state = entityState()
      if (!viewer || !state) return
      preloadingEffects++
      try {
        wireEntityEffects(viewer, state)
        const loaded = playEffects?.loaded
        if (!loaded) return
        let timer: ReturnType<typeof setTimeout> | undefined
        await Promise.race([
          loaded,
          new Promise<void>(resolve => (timer = setTimeout(resolve, timeoutMs)))
        ])
        clearTimeout(timer)
      } finally {
        preloadingEffects--
      }
    },
    /** Each running animation controller's current state. */
    controllerStates: (): Record<string, string> => liveControllerStates(),
    /** The clips the running entity plays now, by identifier; none while Play is off. */
    activeClips: (): readonly string[] => liveClips(),
    /**
     * The entity drawn under each of `cells` (query values), as canvases,
     * with the textures each cell's render controllers pick; the scenario,
     * textures and game view are restored afterwards. Needs the game view.
     */
    captureVariants: async (
      cells: readonly ScenarioValues[],
      size = 160,
      current: () => boolean = () => true
    ): Promise<(HTMLCanvasElement | null)[]> => {
      const viewer = viewerSnapshot()
      const model = viewer?.getModel?.()
      if (!viewer?.openFrameCapture || !model?.setTexture || !entityState() || !cells.length)
        return []
      const capture = await viewer.openFrameCapture(size, size).catch(() => null)
      if (!capture) return []
      const valid = () => viewerSnapshot() === viewer && viewer.getModel?.() === model
      if (!current() || !valid()) {
        capture.dispose()
        return []
      }
      const images: (HTMLCanvasElement | null)[] = []
      const now = () => performance.now() / 1000
      try {
        // Each cell restarts the controller without firing Play effects or
        // asking the live host to apply the capture's textures.
        releaseEntityEffects()
        viewer.setEntityRendering?.(true)
        for (const values of cells) {
          if (!current() || !valid()) break
          // Each cell starts the entity over, so no state carries into the next.
          viewer.setEntityState?.(entityState())
          viewer.setEntityScenario?.(scenarioFor(values, now), scenario.variables)
          // Long enough for controllers to reach their states and finish the crossfades.
          model.runEntity?.(1)
          const frame = model.animator.getEntityRuntime()?.render(model.bones ?? [])
          const paths = (frame?.textures ?? []).map(reference =>
            restingTexturePath(textureFiles(), reference)
          )
          const resolved = await Promise.all(
            paths.map(path =>
              path ? resolveTextureUrl(path).catch(() => null) : Promise.resolve(null)
            )
          )
          try {
            const urls = resolved.flatMap(entry => (entry?.loadedPath ? [entry.url] : []))
            if (!current() || !valid()) break
            await Promise.all([
              urls[0] ? model.setTexture(urls[0]) : undefined,
              model.setTextureLayers?.(urls.slice(1))
            ])
            if (!current() || !valid()) break
            images.push(capture.frame())
          } finally {
            for (const entry of resolved) entry?.asset?.release()
          }
        }
      } finally {
        capture.dispose()
        if (valid()) {
          applyScenario(viewer)
          const selected = selectedTexture()
          if (selected)
            await applyTexture(selected, runtimeSession.generation()).catch(() => undefined)
          if (valid()) applyEntity()
        }
      }
      return images
    },
    /** What the render controllers draw now, or null while no entity runs. */
    /** Hold the entity at a moment of its trace (entity time); null plays on. */
    rewindTo: (time: number | null) => viewerSnapshot()?.rewindEntity?.(time),
    /** Outline the bones a pattern (`leg*`) matches; null clears. */
    /** The bones of the model shown now, by name. */
    boneNames: (): string[] => {
      followRuntime()
      return [...(viewerSnapshot()?.getModel?.()?.getBoneMap().keys() ?? [])]
    },
    highlightBones: (pattern: string | null) => {
      const viewer = viewerSnapshot()
      if (!viewer?.setHighlightedBones) return
      const bones = [...(viewer.getModel?.()?.getBoneMap().keys() ?? [])]
      const matcher = pattern ? bonePatternMatcher(pattern) : null
      viewer.setHighlightedBones(matcher ? bones.filter(bone => matcher.test(bone)) : [])
    },
    renderFrame: (): RenderFrame | null => {
      followRuntime()
      return inspectionRuntime()?.render(viewerSnapshot()?.getModel?.().bones ?? []) ?? null
    },
    /** A Molang expression's value in the running entity's scope, or null. */
    evaluateEntity: (expression: string): number | null => {
      followRuntime()
      return inspectionRuntime()?.evaluate(expression) ?? null
    },
    /** A texture file as an image URL, held until `release` runs. */
    textureThumbnail: async (
      path: string
    ): Promise<{ url: string; release: () => void } | null> => {
      // Render controllers and terrain textures name textures by reference (`textures/entity/pig`), not file.
      const file =
        restingTexturePath(textureFiles(), path) ??
        (await Promise.resolve(props.context?.requestTextureFiles?.([path]))
          .then(files => files?.[0] ?? null)
          .catch(() => null)) ??
        path
      const resolved = await resolveTextureUrl(file).catch(() => null)
      if (!resolved?.loadedPath) {
        resolved?.asset?.release()
        return null
      }
      return { url: resolved.url, release: () => resolved.asset?.release() }
    },
    /** The entity's recent frames, oldest first (about ten seconds of play). */
    entityTrace: (): readonly TraceFrame[] => {
      followRuntime()
      return viewerSnapshot()?.getModel?.().animator.getEntityRuntime()?.trace ?? []
    },
    /** A controller's transitions out of its current state, with their condition values now. */
    controllerTransitions: (id: string): TransitionInspection[] => {
      followRuntime()
      return inspectionRuntime()?.inspectTransitions(id) ?? []
    },
    selectGeometry: async (id: string) => {
      if (!connectedGeometries().includes(id) || selectedGeometry() === id) return
      // A revision can start another lookup before this one returns.
      setSelectedGeometry(id)
      const sessionViewStateValue11 = untrack(sessionViewState)
      if (sessionViewStateValue11)
        runtime.updateViewState(draft => {
          draft.modelPreviewSession = {
            path: props.path,
            selectedGeometry: id,
            selectedTexture: selectedTexture()
          }
        })
      await mountViewer(id)
    },
    selectTexture: (path: string) => {
      if (connectedTextures().includes(path)) setSelectedTexture(path)
    },
    focusSelection: () => viewerSnapshot()?.focusSelection(),
    setCameraView: (view: PreviewCameraView) => viewerSnapshot()?.setCameraView(view),
    getViewer: () => viewerSnapshot(),
    /** The open entity's effect set, shared by Play and the timeline. */
    getEffects: () => entityEffects(),
    isReady: () => viewerSnapshot() != null && !loading(),
    reload: () =>
      props.geometryOverride
        ? applyGeometry(
            props.geometryOverride,
            props.textureOverride ?? null,
            runtimeSession.generation()
          )
        : mountViewer(),
    updateGeometry: async (next: GeometryEntry, changes: readonly GeometryChange[]) => {
      lastIncrementalGeometry = next
      const instance = viewerSnapshot()
      if (instance?.updateGeometry(next, changes)) {
        drawnGeometry = next
        return true
      }
      // Structural edits and external source changes may not have a local target.
      // Rebuild only as a guarded fallback, never as the normal edit path.
      await applyGeometry(next, props.textureOverride ?? null, runtimeSession.generation())
      return false
    }
  }

  return {
    attachCanvasHost,
    loading,
    error,
    status,
    undrawnReason,
    missingAssets: missing.list,
    selectedBiomeTintId,
    biomeTintEnabled,
    biomeTintLayerSelection,
    biomeTintLoading,
    biomeTintError,
    setBiomeTintOpen,
    biomeTintUsages,
    biomeTintCategoryOverride,
    inferredBiomeTintCategory,
    selectedBiomeTint,
    showBiomeTintLayerControls,
    visibleBiomeTints,
    showBiomeTintControls,
    onViewportClick,
    onViewportPointerDown,
    setBiomeTintCategoryOverride,
    persistSession,
    exposed
  }
}
