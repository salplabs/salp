import type { Accessor, Signal } from '@solidjs/signals'
import {
  cloneAnimationDocument,
  inferredAnimationLength,
  keyframeTimesFromClip,
  type AnimationDocument
} from '@salpland/editor-model'
import { jsonEquals } from '@salpland/json-source/jsonEquals'
import type {
  AnimationClipOptionsDraft,
  ModelAnimationPreviewViewer
} from '../modelAnimationBindingTypes'
import type { AnimationTransportViewer } from './useAnimationTransport'
import { isMolangExpressionObject } from '@salpland/molang/json'

type Context = {
  animationDocument: Signal<AnimationDocument | null>
  selectedAnimation: Signal<string | null>
  onAnimateClipChange: (id: string) => void
  clipOptionsTarget: Signal<string | null>
  clipOptionsOpen: Signal<boolean>
  copyRawAnimationValue: (
    document: AnimationDocument,
    from: string,
    to: string,
    animations: Record<string, AnimationDocument['animations'][string]>
  ) => AnimationDocument
  previewRef: Accessor<{
    getViewer?: () => ModelAnimationPreviewViewer | null
    isReady?: () => boolean
  } | null>

  applyAnimationDocument: (next: AnimationDocument) => void
  animationIds: Signal<string[]>
  animateLength: Signal<number>
  emitState: () => void
  uniqueAnimationId: (base: string, document: AnimationDocument) => string
  selectedKeyframeTime: Signal<number | null>
  playingAnimationIds: Signal<string[]>
  stopViewerAnimation: (viewer: AnimationTransportViewer | null, id?: string) => void
  pausedAnimationIds: Signal<string[]>
  animatePlaybackSpeed: Signal<number>
  isClipPaused: (id: string) => boolean
  resumeSelectedAnimation: () => void
  isClipMarkedPlaying: (id: string) => boolean
  pauseSelectedAnimation: () => void
  posedBoneNames: Signal<string[]>
  waitForPreviewViewer: (timeoutMs?: number) => Promise<ModelAnimationPreviewViewer | null>
  reloadViewerAnimations: (options?: { play?: boolean }) => Promise<void>
  resolvedAnimateDuration: Accessor<number>
  animateTime: Signal<number>
  animateStatus: Signal<string | null>
  startAnimateTransport: () => void
  refreshAnimateOverlays: () => void
}
export function createAnimationClipCommands(bindings: Context) {
  function openClipOptions(id: string) {
    if (!bindings.animationDocument[0]()?.animations[id]) return
    if (bindings.selectedAnimation[0]() !== id) bindings.onAnimateClipChange(id)
    bindings.clipOptionsTarget[1](id)
    bindings.clipOptionsOpen[1](true)
  }

  function applyClipOptions(draft: AnimationClipOptionsDraft) {
    const doc = bindings.animationDocument[0]()
    const identifier = draft.identifier.trim()
    const current = doc?.animations[draft.id]
    if (!doc || !current || !identifier) return
    if (!/^[A-Za-z0-9_.:-]+$/.test(identifier)) return
    if (identifier !== draft.id && doc.animations[identifier]) return
    if (draft.length + 1e-6 < (keyframeTimesFromClip(current).at(-1) ?? 0)) return

    const nextClip = { ...current }
    if (draft.loop === 'loop') nextClip.loop = true
    else if (draft.loop === 'hold') nextClip.loop = 'hold_on_last_frame'
    else if (current.loop !== false) delete nextClip.loop

    const currentLength = current.animation_length ?? inferredAnimationLength(current)
    if (Math.abs(currentLength - draft.length) > 1e-6) {
      if (draft.length > 0) nextClip.animation_length = draft.length
      else delete nextClip.animation_length
    }

    const updateStringField = (
      field: 'anim_time_update' | 'start_delay' | 'loop_delay',
      value: string
    ) => {
      const trimmed = value.trim()
      if (trimmed)
        nextClip[field] = isMolangExpressionObject(current[field])
          ? { ...current[field], expression: trimmed }
          : trimmed
      else Reflect.deleteProperty(nextClip, field)
    }
    updateStringField('anim_time_update', draft.anim_time_update)
    updateStringField('start_delay', draft.start_delay)
    updateStringField('loop_delay', draft.loop_delay)

    const trimmedBlendWeight = draft.blend_weight.trim()
    if (trimmedBlendWeight) {
      nextClip.blend_weight = isMolangExpressionObject(current.blend_weight)
        ? { ...current.blend_weight, expression: trimmedBlendWeight }
        : typeof current.blend_weight === 'number' && Number.isFinite(Number(trimmedBlendWeight))
          ? Number(trimmedBlendWeight)
          : trimmedBlendWeight
    } else {
      delete nextClip.blend_weight
    }
    if (draft.override_previous_animation) nextClip.override_previous_animation = true
    else if (current.override_previous_animation !== false)
      delete nextClip.override_previous_animation

    const animations = { ...doc.animations }
    if (identifier !== draft.id) Reflect.deleteProperty(animations, draft.id)
    animations[identifier] = nextClip
    let next =
      identifier === draft.id
        ? { ...doc, animations }
        : bindings.copyRawAnimationValue(doc, draft.id, identifier, animations)
    if (
      identifier !== draft.id &&
      next.rawAnimationValues &&
      Object.prototype.hasOwnProperty.call(next.rawAnimationValues, draft.id)
    ) {
      const rawAnimationValues = { ...next.rawAnimationValues }
      Reflect.deleteProperty(rawAnimationValues, draft.id)
      next = { ...next, rawAnimationValues }
    }
    if (identifier === draft.id && jsonEquals(nextClip, current)) return

    if (identifier !== draft.id) {
      const viewer = bindings.previewRef()?.getViewer?.() as ModelAnimationPreviewViewer | null
      viewer?.renameAnimation?.(draft.id, identifier)
    }
    bindings.applyAnimationDocument(next)
    bindings.animationIds[1](Object.keys(next.animations))
    bindings.selectedAnimation[1](identifier)
    bindings.clipOptionsTarget[1](identifier)
    bindings.animateLength[1](inferredAnimationLength(next.animations[identifier]!))
    bindings.emitState()
  }

  /** Add an empty clip, its id from `base` (numbered when taken), select it and return its id. */
  function createAnimationClip(
    base = 'animation.model.new',
    options: { loop?: boolean } = {}
  ): string | null {
    const doc = bindings.animationDocument[0]()
    if (!doc) return null
    const id = bindings.uniqueAnimationId(base, doc)
    const next = {
      ...doc,
      animations: {
        ...doc.animations,
        [id]: { ...(options.loop ? { loop: true } : {}), animation_length: 1, bones: {} }
      }
    }
    bindings.applyAnimationDocument(next)
    bindings.animationIds[1](Object.keys(next.animations))
    bindings.selectedAnimation[1](id)
    bindings.animateLength[1](1)
    bindings.selectedKeyframeTime[1](null)
    bindings.emitState()
    return id
  }

  /** Copy the selected clip; returns the copy's id. */
  function duplicateAnimationClip(): string | null {
    const doc = bindings.animationDocument[0]()
    const id = bindings.selectedAnimation[0]()
    if (!doc || !id || !doc.animations[id]) return null
    const nextId = bindings.uniqueAnimationId(`${id}_copy`, doc)
    const next = bindings.copyRawAnimationValue(doc, id, nextId, {
      ...doc.animations,
      [nextId]: cloneAnimationDocument({
        formatVersion: doc.formatVersion,
        animations: { copy: doc.animations[id]! },
        extras: {}
      }).animations.copy!
    })
    bindings.applyAnimationDocument(next)
    bindings.animationIds[1](Object.keys(next.animations))
    bindings.selectedAnimation[1](nextId)
    bindings.emitState()
    return nextId
  }

  function deleteAnimationClip() {
    const doc = bindings.animationDocument[0]()
    const current = bindings.selectedAnimation[0]()
    if (!doc || !current || !doc.animations[current]) return
    const viewer = bindings.previewRef()?.getViewer?.() as ModelAnimationPreviewViewer | null
    const playingAnimationIdsValue2 = bindings.playingAnimationIds[0]()
    if (playingAnimationIdsValue2.includes(current)) bindings.stopViewerAnimation(viewer, current)
    const animations = { ...doc.animations }
    Reflect.deleteProperty(animations, current)
    const next = { ...doc, animations }
    if (
      next.rawAnimationValues &&
      Object.prototype.hasOwnProperty.call(next.rawAnimationValues, current)
    ) {
      const rawAnimationValues = { ...next.rawAnimationValues }
      Reflect.deleteProperty(rawAnimationValues, current)
      next.rawAnimationValues = rawAnimationValues
    }
    const nextIds = Object.keys(next.animations)
    const nextSelected = nextIds[0] ?? null
    bindings.applyAnimationDocument(next)
    bindings.animationIds[1](nextIds)
    bindings.playingAnimationIds[1](playingAnimationIdsValue2.filter(id => id !== current))
    bindings.pausedAnimationIds[1](bindings.pausedAnimationIds[0]().filter(id => id !== current))
    bindings.selectedAnimation[1](nextSelected)
    bindings.selectedKeyframeTime[1](null)
    bindings.animateLength[1](
      nextSelected ? inferredAnimationLength(next.animations[nextSelected]!) : 0
    )
    bindings.emitState()
  }

  function setAnimatePlaybackSpeed(raw: string | number) {
    const speed = Number(raw)
    if (!Number.isFinite(speed) || speed <= 0) return
    bindings.animatePlaybackSpeed[1](speed)
    const viewer = bindings.previewRef()?.getViewer?.() as ModelAnimationPreviewViewer | null
    viewer?.setAnimationPlaybackSpeed?.(speed)
    bindings.emitState()
  }

  function toggleClipPlaying(id: string) {
    void toggleClipPlayingAsync(id)
  }

  async function toggleClipPlayingAsync(id: string) {
    if (bindings.isClipPaused(id)) {
      bindings.selectedAnimation[1](id)
      bindings.resumeSelectedAnimation()
      return
    }
    if (bindings.isClipMarkedPlaying(id)) {
      bindings.selectedAnimation[1](id)
      bindings.pauseSelectedAnimation()
      return
    }
    const clip = bindings.animationDocument[0]()?.animations[id]

    // Clip play/pause always focuses that clip so the timeline follows it.
    bindings.selectedAnimation[1](id)
    bindings.selectedKeyframeTime[1](null)
    bindings.posedBoneNames[1]([])
    if (clip) {
      const length = clip.animation_length ?? inferredAnimationLength(clip)
      if (length > 0) bindings.animateLength[1](length)
    }

    const playingAnimationIdsValue3 = bindings.playingAnimationIds[0]()
    bindings.playingAnimationIds[1]([...playingAnimationIdsValue3.filter(pid => pid !== id), id])
    const pausedAnimationIdsValue4 = bindings.pausedAnimationIds[0]()
    bindings.pausedAnimationIds[1](pausedAnimationIdsValue4.filter(pid => pid !== id))

    let viewer = await bindings.waitForPreviewViewer(1500)
    if (!viewer?.playAnimation || !viewer.listAnimationIds?.()?.includes(id)) {
      await bindings.reloadViewerAnimations({ play: true })
      viewer = await bindings.waitForPreviewViewer(1500)
    }

    viewer?.selectAnimation?.(id)

    const length = bindings.resolvedAnimateDuration()
    // Restart from 0 when the playhead is at/past the end (once/hold finished, or
    // loop scrubber stuck at the boundary).
    let seekTime = bindings.animateTime[0]()
    if (length > 0 && seekTime >= length - 1e-4) {
      seekTime = 0
      bindings.animateTime[1](seekTime)
    }
    viewer?.seekAnimation?.(id, seekTime)
    const played = viewer?.playAnimation?.(id, { exclusive: false })
    if (played === false) {
      bindings.animateStatus[1](`Animation "${id}" is not available on the current model.`)
      bindings.playingAnimationIds[1](playingAnimationIdsValue3.filter(pid => pid !== id))
      bindings.pausedAnimationIds[1](pausedAnimationIdsValue4.filter(pid => pid !== id))
      bindings.emitState()
      return
    }
    bindings.startAnimateTransport()

    bindings.refreshAnimateOverlays()
    bindings.emitState()
  }

  return {
    toggleClipPlayingAsync,
    openClipOptions,
    applyClipOptions,
    createAnimationClip,
    duplicateAnimationClip,
    deleteAnimationClip,
    setAnimatePlaybackSpeed,
    toggleClipPlaying
  }
}
