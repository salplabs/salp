import type { ModelViewerAnimationState } from '@salplabs/model-viewer/editor'
import type { Accessor, Setter } from '@solidjs/signals'
import type {
  AnimationDocument,
  AnimationKeyframeFormat,
  AnimationTransformChannel,
  EditableBone
} from '@salplabs/editor-model'
import type { ModelResource } from './modelEditorResource'
import type { ModelPreviewContext } from '~/shared/preview/previewContext'
import type { EffectLayerViewer, EntityEffectSet } from './entityEffectSet'
import type { ModelEditTool, ModelSidePanel } from './runtime/useModelSelectionState'

export type ModelAnimationPreviewViewer = {
  loadAnimations?: (animations: Record<string, unknown>) => void
  upsertAnimation?: (id: string, animation: unknown) => void
  removeAnimation?: (id: string) => boolean
  renameAnimation?: (from: string, to: string) => boolean
  playAnimation?: (id: string, options?: { exclusive?: boolean }) => boolean | undefined
  setClipPlaying?: (id: string, playing: boolean) => boolean | undefined
  stopAnimation?: (id?: string) => boolean | undefined
  getPlayingAnimationIds?: () => string[]
  selectAnimation?: (id: string | null) => boolean | undefined
  pauseAnimation?: (id?: string) => void
  resetToBindPose?: () => void
  seekAnimation?: (id: string, time: number) => boolean | undefined
  getAnimationState?: () => ModelViewerAnimationState
  listAnimationIds?: () => string[]
  setOnionSkin?: (
    options: {
      animationId: string
      layers: { time: number; color?: number; opacity?: number }[]
      bones?: string[] | null
    } | null
  ) => void
  setKeyframeBoneHighlights?: (names: Iterable<string> | null) => void
  setAnimationPlaybackSpeed?: (speed: number) => void
} & EffectLayerViewer

export type PendingKeyframeFormatConversion = {
  animationId: string
  bone: string
  time: number
  channel: AnimationTransformChannel
  format: AnimationKeyframeFormat
}

export type OnionMode = 'previous' | 'neighbors' | 'neighbors_rest'

export type ModelAnimationBindingProps = {
  path: string
  seedIdentifier?: string | null
  context?: ModelPreviewContext | null
  animationPath?: string | null
  initialTool?: 'animate' | null
  animateLaunchId?: number
}

export type ModelAnimationBindingOptions = {
  props: ModelAnimationBindingProps
  storedModelView: Record<string, unknown>
  modelResource: Accessor<ModelResource | null | undefined>
  document: Accessor<import('@salplabs/editor-model').GeometryDocument | null>
  loading: Accessor<boolean>
  sidePanel: Accessor<ModelSidePanel>
  setSidePanel: Setter<ModelSidePanel>
  tool: Accessor<ModelEditTool>
  writeTool: Setter<ModelEditTool>
  bones: Accessor<EditableBone[]>
  selectedBoneName: Accessor<string | null>
  setSelectedBoneName: Setter<string | null>
  setSelectedBoneGroup: Setter<string[]>
  setSelectedCubeIndex: Setter<number | null>
  setSelectedLocatorName: Setter<string | null>
  currentElementLocked: Accessor<boolean>
  selectBoneByName: (name: string) => void
  activeGeometry: Accessor<{ description: { identifier?: string } } | null>
  connectedAnimationPaths: Accessor<string[]>
  setConnectedAnimationPaths: Setter<string[]>
  /** The panel gives the animation binding and edit session the same signals. */
  animationDocument: Accessor<AnimationDocument | null>
  setAnimationDocument: Setter<AnimationDocument | null>
  activeAnimationPath: Accessor<string | null>
  setActiveAnimationPath: Setter<string | null>
  animationIds: Accessor<string[]>
  setAnimationIds: Setter<string[]>
  selectedAnimation: Accessor<string | null>
  setSelectedAnimation: Setter<string | null>
  animateStatus: Accessor<string | null>
  setAnimateStatus: Setter<string | null>
  persistModelEditLayout: () => void
  emitState: () => void
  getPreviewPanel: () => {
    getViewer?: () => ModelAnimationPreviewViewer | null
    /** The open entity's effect set, shared with Play. */
    getEffects?: () => EntityEffectSet | null
    isReady?: () => boolean
  } | null
  isElementLocked: (bone: string, cube?: number | null, locator?: string | null) => boolean
  selectBone: (bone: EditableBone) => void
  applyAnimationEdit: (next: AnimationDocument) => void
  /** Returns false if `replaced` isn't shown any more. */
  bindAnimationSource: (
    next: AnimationDocument,
    path: string,
    source: string,
    replaced?: AnimationDocument | null
  ) => Promise<boolean>
  readAnimationSource: (path: string, isCurrent: () => boolean) => Promise<string | null>
  undo: () => void | Promise<void>
  redo: () => void | Promise<void>
}

export type AnimationClipOptionsDraft = {
  id: string
  identifier: string
  loop: 'once' | 'loop' | 'hold'
  length: number
  anim_time_update: string
  start_delay: string
  loop_delay: string
  blend_weight: string
  override_previous_animation: boolean
}
