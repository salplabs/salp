import type { ModelEditorViewport } from '@salplabs/model-viewer/editor'
import type { Accessor, Setter } from '@solidjs/signals'
import type {
  AnimationDocument,
  AnimationKeyframeFormat,
  AnimationTransformChannel,
  EditableBone
} from '@salplabs/editor-model'
import type { ModelResource } from './modelEditorResource'
import type { ModelPreviewContext } from '~/workbench/preview/previewContext'
import type { EffectLayerViewer, EntityEffectSet } from './entityEffectSet'
import { type ModelEditTool, type ModelSidePanel } from './runtime/modelViewSettings'

export type ModelAnimationPreviewViewer = Partial<
  Pick<
    ModelEditorViewport,
    | 'loadAnimations'
    | 'upsertAnimation'
    | 'removeAnimation'
    | 'renameAnimation'
    | 'playAnimation'
    | 'setClipPlaying'
    | 'stopAnimation'
    | 'selectAnimation'
    | 'pauseAnimation'
    | 'resetToBindPose'
    | 'seekAnimation'
    | 'getAnimationState'
    | 'listAnimationIds'
    | 'setOnionSkin'
    | 'setKeyframeBoneHighlights'
    | 'setAnimationPlaybackSpeed'
  >
> &
  EffectLayerViewer

export type PendingKeyframeFormatConversion = {
  animationId: string
  bone: string
  time: number
  channel: AnimationTransformChannel
  format: AnimationKeyframeFormat
}

export type OnionMode = 'previous' | 'neighbors' | 'neighbors_rest'

type ModelAnimationBindingProps = {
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
  selectedBoneNameNow: () => string | null
  selectPosedBone: (bone: string) => void
  selectKeyBone: (name: string) => void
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
