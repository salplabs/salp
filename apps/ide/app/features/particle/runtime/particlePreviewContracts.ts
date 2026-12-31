import type { ParticleHandleKey, ParticleStageGuides } from '@salplabs/editor-particle'
import type {
  ParticlePath,
  ParticleRuntime as ParticleRuntimeType
} from '@salplabs/particle-renderer'
import type { ParticlePreviewContext } from '~/shared/preview/previewContext'
import type { PreviewCameraView } from '~/shared/preview/previewContracts'
import type { PreviewResource } from '~/workbench/resources/editorResources'
import type { ParticlePreviewSettings } from '../types'
import type { ParticleStageEntity } from './particleStageEntity'

export type ThreeModule = typeof import('~/shared/preview/scenePrimitives')
export type ViewportOrbitModule = typeof import('@salplabs/model-viewer/orbit')
export type CameraSnapshot = {
  path: string
  position: [number, number, number]
  target: [number, number, number]
  view: PreviewCameraView
  up: [number, number, number]
  projection: 'perspective' | 'orthographic'
  /** Of a camera whose height fits its distance, which is how a new one starts. */
  zoom: number
}

export type ParticlePreviewPanelInput = {
  /** Whether the panel shows. One that waits behind another tab stands still. */
  isPanelShown?(): boolean
  path: string
  context: ParticlePreviewContext | null
  previewResource: PreviewResource<ParticleRuntimeType>
  liveEdit?: boolean
  initialPlaying?: boolean
  previewSettings?: ParticlePreviewSettings
  /** Emitter outline, arrows and planes drawn over the effect; omitted in plain previews. */
  guides?: ParticleStageGuides | null
  /** `move` carries the new value; `start` and `end` bracket one undo step. */
  onHandle?(
    phase: 'start' | 'move' | 'end',
    key: ParticleHandleKey,
    value: number | number[] | null
  ): void
  /** The particle picked on the stage, by birth order. */
  picked?: number | null
  pickedPath?: ParticlePath | null
  onPick?(id: number | null): void
  /** The linked effect whose recipe is shown; its particles are the ones to pick. */
  part?: string | null
  /** Whether an effect is drawn: linked effects can be soloed and muted. */
  isShown?(path: string): boolean
  /** The entity standing on the stage with the effect. */
  entity?: Pick<ParticleStageEntity, 'locator' | 'follow' | 'bounds' | 'shown'>
  /** Effect time worth showing, when known better than the file's own times. */
  effectDuration?: number | null
  /** When a one-shot effect has nothing left to show and starts over. */
  replayAt?: number | null
}
export type ParticlePreviewPanelProps = Readonly<ParticlePreviewPanelInput>
