import type { Accessor, Setter } from '@solidjs/signals'
import {
  cloneAnimationDocument,
  inferredAnimationLength,
  keyframeTimesFromClip,
  type AnimationDocument
} from '@salplabs/editor-model'
import { jsonEquals } from '@salplabs/json-source/jsonEquals'
import type {
  AnimationClipOptionsDraft,
  ModelAnimationPreviewViewer
} from '../modelAnimationBindingTypes'
import type { AnimationTransportViewer } from './useAnimationTransport'
import { isMolangExpressionObject } from '@salplabs/molang/json'

type Context = {
  animationDocument: Accessor<AnimationDocument | null>
  selectedAnimation: Accessor<string | null>
  setSelectedAnimation: Setter<string | null>
  onAnimateClipChange: (id: string) => void
  setClipOptionsTarget: Setter<string | null>
  writeClipOptionsOpen: Setter<boolean>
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
  setAnimationIds: Setter<string[]>
  setAnimateLength: Setter<number>
  emitState: () => void
  uniqueAnimationId: (base: string, document: AnimationDocument) => string
  setSelectedKeyframeTime: Setter<number | null>
  playingAnimationIds: Accessor<string[]>
  setPlayingAnimationIds: Setter<string[]>
  stopViewerAnimation: (viewer: AnimationTransportViewer | null, id?: string) => void
  pausedAnimationIds: Accessor<string[]>
  setPausedAnimationIds: Setter<string[]>
  writeAnimatePlaybackSpeed: Setter<number>
  isClipPaused: (id: string) => boolean
  resumeSelectedAnimation: () => void
  isClipMarkedPlaying: (id: string) => boolean
  pauseSelectedAnimation: () => void
  setPosedBoneNames: Setter<string[]>
  waitForPreviewViewer: (timeoutMs?: number) => Promise<ModelAnimationPreviewViewer | null>
  reloadViewerAnimations: (options?: { play?: boolean }) => Promise<void>
  resolvedAnimateDuration: Accessor<number>
  animateTime: Accessor<number>
  setAnimateTime: Setter<number>
  setAnimateStatus: Setter<string | null>
  startAnimateTransport: () => void
  refreshAnimateOverlays: () => void
}
export function createAnimationClipCommands(bindings: Context) {
  function openClipOptions(id: string) {
    if (!bindings.animationDocument()?.animations[id]) return
    if (bindings.selectedAnimation() !== id) bindings.onAnimateClipChange(id)
    bindings.setClipOptionsTarget(id)
    bindings.writeClipOptionsOpen(true)
  }

  function applyClipOptions(draft: AnimationClipOptionsDraft) {
    const doc = bindings.animationDocument()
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
    bindings.setAnimationIds(Object.keys(next.animations))
    bindings.setSelectedAnimation(identifier)
    bindings.setClipOptionsTarget(identifier)
    bindings.setAnimateLength(inferredAnimationLength(next.animations[identifier]!))
    bindings.emitState()
  }

  /** Add an empty clip, its id from `base` (numbered when taken), select it and return its id. */
  function createAnimationClip(
    base = 'animation.model.new',
    options: { loop?: boolean } = {}
  ): string | null {
    const doc = bindings.animationDocument()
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
    bindings.setAnimationIds(Object.keys(next.animations))
    bindings.setSelectedAnimation(id)
    bindings.setAnimateLength(1)
    bindings.setSelectedKeyframeTime(null)
    bindings.emitState()
    return id
  }

  /** Copy the selected clip; returns the copy's id. */
  function duplicateAnimationClip(): string | null {
    const doc = bindings.animationDocument()
    const id = bindings.selectedAnimation()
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
    bindings.setAnimationIds(Object.keys(next.animations))
    bindings.setSelectedAnimation(nextId)
    bindings.emitState()
    return nextId
  }

  function deleteAnimationClip() {
    const doc = bindings.animationDocument()
    const current = bindings.selectedAnimation()
    if (!doc || !current || !doc.animations[current]) return
    const viewer = bindings.previewRef()?.getViewer?.() as ModelAnimationPreviewViewer | null
    const playingAnimationIdsValue2 = bindings.playingAnimationIds()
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
    bindings.setAnimationIds(nextIds)
    bindings.setPlayingAnimationIds(playingAnimationIdsValue2.filter(id => id !== current))
    bindings.setPausedAnimationIds(bindings.pausedAnimationIds().filter(id => id !== current))
    bindings.setSelectedAnimation(nextSelected)
    bindings.setSelectedKeyframeTime(null)
    bindings.setAnimateLength(
      nextSelected ? inferredAnimationLength(next.animations[nextSelected]!) : 0
    )
    bindings.emitState()
  }

  function setAnimatePlaybackSpeed(raw: string | number) {
    const speed = Number(raw)
    if (!Number.isFinite(speed) || speed <= 0) return
    bindings.writeAnimatePlaybackSpeed(speed)
    const viewer = bindings.previewRef()?.getViewer?.() as ModelAnimationPreviewViewer | null
    viewer?.setAnimationPlaybackSpeed?.(speed)
    bindings.emitState()
  }

  function toggleClipPlaying(id: string) {
    void toggleClipPlayingAsync(id)
  }

  async function toggleClipPlayingAsync(id: string) {
    if (bindings.isClipPaused(id)) {
      bindings.setSelectedAnimation(id)
      bindings.resumeSelectedAnimation()
      return
    }
    if (bindings.isClipMarkedPlaying(id)) {
      bindings.setSelectedAnimation(id)
      bindings.pauseSelectedAnimation()
      return
    }
    const clip = bindings.animationDocument()?.animations[id]

    // Clip play/pause always focuses that clip so the timeline follows it.
    bindings.setSelectedAnimation(id)
    bindings.setSelectedKeyframeTime(null)
    bindings.setPosedBoneNames([])
    if (clip) {
      const length = clip.animation_length ?? inferredAnimationLength(clip)
      if (length > 0) bindings.setAnimateLength(length)
    }

    const playingAnimationIdsValue3 = bindings.playingAnimationIds()
    bindings.setPlayingAnimationIds([...playingAnimationIdsValue3.filter(pid => pid !== id), id])
    const pausedAnimationIdsValue4 = bindings.pausedAnimationIds()
    bindings.setPausedAnimationIds(pausedAnimationIdsValue4.filter(pid => pid !== id))

    let viewer = await bindings.waitForPreviewViewer(1500)
    if (!viewer?.playAnimation || !viewer.listAnimationIds?.()?.includes(id)) {
      await bindings.reloadViewerAnimations({ play: true })
      viewer = await bindings.waitForPreviewViewer(1500)
    }

    viewer?.selectAnimation?.(id)

    const length = bindings.resolvedAnimateDuration()
    // Restart from 0 when the playhead is at/past the end (once/hold finished, or
    // loop scrubber stuck at the boundary).
    let seekTime = bindings.animateTime()
    if (length > 0 && seekTime >= length - 1e-4) {
      seekTime = 0
      bindings.setAnimateTime(seekTime)
    }
    viewer?.seekAnimation?.(id, seekTime)
    const played = viewer?.playAnimation?.(id, { exclusive: false })
    if (played === false) {
      bindings.setAnimateStatus(`Animation "${id}" is not available on the current model.`)
      bindings.setPlayingAnimationIds(playingAnimationIdsValue3.filter(pid => pid !== id))
      bindings.setPausedAnimationIds(pausedAnimationIdsValue4.filter(pid => pid !== id))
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
