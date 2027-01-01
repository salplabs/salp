import type { GeometryEntry } from '@salplabs/editor-model'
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
import type { LinkedFiles } from '~/workbench/editor/linkedFiles'
import type { PreviewResource } from '~/workbench/resources/editorResources'
import type { ModelPreviewContext } from '~/shared/preview/previewContext'
import type { PreviewCameraView } from '~/shared/preview/previewContracts'
import type { BiomeTintLayerSelection } from '~/features/biome/model/biomeTint'
import type { EffectLayerViewer } from '../../entityEffectSet'
import type { ScenarioValues } from '../../entityScenario'
import type { PixelRect } from '../../modelPaint'
import type { AttachablePreviewContext, ModelPreviewSelection } from '../../types'
import type { ItemDisplayViewer } from '../itemDisplayPreview'
import type { ModelRuntime, PreviewSession } from '../runtime'
import type { ModelViewportSettings } from '../useModelSelectionState'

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
export type ModelPreviewPanelProps = Readonly<ModelPreviewPanelInput>
export type ViewportHit = {
  bone: string
  cube: number | null
  locator?: string | null
  face?: string | null
}
export type ViewportTransform = {
  selection: ViewportHit
  mode: 'move' | 'rotate' | 'scale'
  position: [number, number, number]
  rotation: [number, number, number]
  scale: [number, number, number]
  resize?: { axis: 0 | 1 | 2; side: 1 | -1; amount: number }
}
export type ModelPreviewPanelCallbacks = {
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
export type SavedCamera = {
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

export type ViewerSession = PreviewSession<ViewerHandle>
/** What every part of the preview may use: its input, its callbacks, and the viewer of the tab. */
export type PreviewHost = {
  props: ModelPreviewPanelProps
  callbacks: ModelPreviewPanelCallbacks
  runtime: Omit<ModelRuntime, 'panels' | 'ownsKey'>
  viewerSession: ViewerSession
}
