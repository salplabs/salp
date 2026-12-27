import type { Accessor, Signal } from '@solidjs/signals'
import {
  type BoneKeyframeChannelDetail,
  type BoneKeyframeSideDetail,
  convertBoneKeyframeChannelFormat,
  getBoneKeyframeChannelDetail,
  getBoneKeyframeSideDetail,
  inferredAnimationLength,
  removeBoneKeyframeChannelAt,
  setBoneKeyframeChannelRaw,
  setBoneKeyframeChannelSide,
  setBoneKeyframeChannelValue,
  type AnimationDocument,
  type AnimationEventTrackName,
  type AnimationKeyframeFormat,
  type AnimationKeyframeSide,
  type AnimationKeyframeValue,
  type AnimationSimpleValue,
  type AnimationTransformChannel
} from '@salpland/editor-model'
import { jsonEquals } from '@salpland/json-source/jsonEquals'
import type {
  ModelAnimationPreviewViewer,
  PendingKeyframeFormatConversion
} from '../modelAnimationBindingTypes'

type Context = {
  snapshotEditTarget(): {
    bone: string | null
    time: number | null
    channel: AnimationTransformChannel
  }
  animationDocument: Signal<AnimationDocument | null>
  selectedAnimation: Signal<string | null>
  selectedBoneName: Signal<string | null>
  selectedKeyframeTime: Signal<number | null>
  isElementLocked: (bone: string, cube?: number | null, locator?: string | null) => boolean
  selectedKeyframeChannel: Signal<'position' | 'rotation' | 'scale'>
  animateStatus: Signal<string | null>
  applyAnimationDocument: (next: AnimationDocument) => void
  selectedAnimationMarker: Signal<{
    channel: AnimationTransformChannel
    time: number
    bones: string[]
  } | null>
  emitState: () => void
  keyframeFormatWarning: Signal<string | null>
  selectedKeyframeFormat: Signal<AnimationKeyframeFormat>
  onAnimateSeek: (time: number, options?: { select?: boolean; emit?: boolean }) => void
  pendingKeyframeFormatConversion: Signal<PendingKeyframeFormatConversion | null>
  keyframeFormatConfirmOpen: Signal<boolean>
  selectedKeyframeChannelDetail: Accessor<BoneKeyframeChannelDetail | null>
  selectedKeyframeSideDetail: Accessor<BoneKeyframeSideDetail | null>
  selectedKeyframeSide: Signal<AnimationKeyframeSide>
  selectedAnimateEvent: Signal<{ track: AnimationEventTrackName; time: number } | null>
  eventDraftValue: Signal<string>
  posedBoneNames: Signal<string[]>
  animateLength: Signal<number>
  previewRef: Accessor<{
    getViewer?: () => ModelAnimationPreviewViewer | null
    isReady?: () => boolean
  } | null>

  resolvedAnimateDuration: Accessor<number>
  animateTime: Signal<number>
  animatePlaying: Accessor<boolean>
  startAnimateTransport: () => void
  refreshAnimateOverlays: () => void
}
export function createAnimationKeyframeValues(bindings: Context) {
  function onAnimateDeleteSelectedChannel() {
    const doc = bindings.animationDocument[0]()
    const id = bindings.selectedAnimation[0]()
    const bone = bindings.snapshotEditTarget().bone
    const time = bindings.snapshotEditTarget().time
    if (!doc || !id || !bone || time == null || bindings.isElementLocked(bone)) return
    const clip = doc.animations[id]
    if (!clip) return
    const nextClip = removeBoneKeyframeChannelAt(
      clip,
      bone,
      time,
      bindings.selectedKeyframeChannel[0]()
    )
    if (jsonEquals(nextClip, clip)) {
      bindings.animateStatus[1]('The selected channel is locked, malformed, or opaque.')
      return
    }
    bindings.applyAnimationDocument({
      ...doc,
      animations: { ...doc.animations, [id]: nextClip }
    })
    bindings.selectedAnimationMarker[1](null)
    bindings.selectedKeyframeTime[1](null)
    bindings.emitState()
  }

  function applyAnimateKeyframeFormatConversion(pending: PendingKeyframeFormatConversion) {
    const doc = bindings.animationDocument[0]()
    const clip = doc?.animations[pending.animationId]
    if (!doc || !clip) return
    const result = convertBoneKeyframeChannelFormat(
      clip,
      pending.bone,
      pending.time,
      pending.channel,
      pending.format
    )
    const selectedAnimationValue1 = bindings.selectedAnimation[0]()
    if (result.blockedReason) {
      if (selectedAnimationValue1 === pending.animationId)
        bindings.keyframeFormatWarning[1](result.blockedReason)
      return
    }
    if (!result.changed) {
      if (selectedAnimationValue1 === pending.animationId) {
        bindings.selectedKeyframeFormat[1](pending.format)
        bindings.keyframeFormatWarning[1](null)
      }
      return
    }
    bindings.applyAnimationDocument({
      ...doc,
      animations: { ...doc.animations, [pending.animationId]: result.clip }
    })
    if (selectedAnimationValue1 === pending.animationId) {
      bindings.selectedKeyframeFormat[1](pending.format)
      bindings.keyframeFormatWarning[1](null)
      bindings.onAnimateSeek(pending.time)
    }
    bindings.emitState()
  }

  function onAnimateKeyframeFormatConfirm() {
    const pending = bindings.pendingKeyframeFormatConversion[0]()
    if (!pending) return
    bindings.pendingKeyframeFormatConversion[1](null)
    bindings.keyframeFormatConfirmOpen[1](false)
    applyAnimateKeyframeFormatConversion(pending)
  }

  function onAnimateKeyframeFormatDialogOpenChange(open: boolean) {
    bindings.keyframeFormatConfirmOpen[1](open)
    if (!open) bindings.pendingKeyframeFormatConversion[1](null)
  }

  function onAnimateSelectKeyframeFormat(format: AnimationKeyframeFormat) {
    const detail = bindings.selectedKeyframeChannelDetail()
    if (!detail || detail.kind === 'missing') {
      bindings.selectedKeyframeFormat[1](format)
      bindings.keyframeFormatWarning[1](null)
      return
    }
    if (detail.format === format) return
    const doc = bindings.animationDocument[0]()
    const id = bindings.selectedAnimation[0]()
    const bone = bindings.snapshotEditTarget().bone
    const time = bindings.snapshotEditTarget().time
    if (!doc || !id || !bone || time == null) return
    const clip = doc.animations[id]
    if (!clip) return
    const selectedKeyframeChannelValue2 = bindings.selectedKeyframeChannel[0]()
    const result = convertBoneKeyframeChannelFormat(
      clip,
      bone,
      time,
      selectedKeyframeChannelValue2,
      format
    )
    if (result.blockedReason) {
      bindings.keyframeFormatWarning[1](result.blockedReason)
      return
    }
    const pending: PendingKeyframeFormatConversion = {
      animationId: id,
      bone,
      time,
      channel: selectedKeyframeChannelValue2,
      format
    }
    if (result.destructive) {
      bindings.pendingKeyframeFormatConversion[1](pending)
      bindings.keyframeFormatConfirmOpen[1](true)
      return
    }
    applyAnimateKeyframeFormatConversion(pending)
  }

  function updateSelectedKeyframeSimpleValue(
    channel: AnimationTransformChannel,
    value: AnimationSimpleValue
  ) {
    const doc = bindings.animationDocument[0]()
    const id = bindings.selectedAnimation[0]()
    const bone = bindings.snapshotEditTarget().bone
    const time = bindings.snapshotEditTarget().time
    if (!doc || !id || !bone || time == null || bindings.isElementLocked(bone)) return
    const clip = doc.animations[id]
    if (!clip) return
    const nextClip = setBoneKeyframeChannelValue(clip, bone, time, channel, value, {
      materializeStart: true
    })
    if (jsonEquals(nextClip, clip)) return
    bindings.applyAnimationDocument({
      ...doc,
      animations: { ...doc.animations, [id]: nextClip }
    })
    bindings.onAnimateSeek(time)
    bindings.emitState()
  }

  function updateSelectedKeyframeSimpleAxis(
    channel: AnimationTransformChannel,
    axis: 0 | 1 | 2,
    raw: string
  ) {
    const current = bindings.selectedKeyframeSideDetail()?.components
    const base: [number | string, number | string, number | string] = current
      ? [...current]
      : channel === 'scale'
        ? [1, 1, 1]
        : [0, 0, 0]
    const trimmed = raw.trim()
    if (!trimmed) return
    const parsed = Number(trimmed)
    base[axis] = Number.isFinite(parsed) ? parsed : trimmed
    updateSelectedKeyframeSimpleValue(channel, base)
  }

  function updateSelectedKeyframeSimpleMolang(channel: AnimationTransformChannel, raw: string) {
    const value = raw.trim()
    if (!value) return
    updateSelectedKeyframeSimpleValue(channel, value)
  }

  function updateSelectedKeyframeSideAxis(
    channel: AnimationTransformChannel,
    side: AnimationKeyframeSide,
    axis: 0 | 1 | 2,
    raw: string
  ) {
    const doc = bindings.animationDocument[0]()
    const id = bindings.selectedAnimation[0]()
    const bone = bindings.snapshotEditTarget().bone
    const time = bindings.snapshotEditTarget().time
    if (!doc || !id || !bone || time == null || bindings.isElementLocked(bone)) return
    const clip = doc.animations[id]
    if (!clip) return
    const detail = getBoneKeyframeSideDetail(clip, bone, time, channel, side)
    if (detail.kind === 'opaque') return
    const base: [number | string, number | string, number | string] = detail.components
      ? [...detail.components]
      : channel === 'scale'
        ? [1, 1, 1]
        : [0, 0, 0]
    const trimmed = raw.trim()
    if (!trimmed) return
    const parsed = Number(trimmed)
    base[axis] = Number.isFinite(parsed) ? parsed : trimmed
    const nextClip = setBoneKeyframeChannelSide(clip, bone, time, channel, side, base, {
      materializeStart: true
    })
    bindings.applyAnimationDocument({
      ...doc,
      animations: { ...doc.animations, [id]: nextClip }
    })
    bindings.onAnimateSeek(time)
    bindings.emitState()
  }

  function updateSelectedKeyframeSideMolang(
    channel: AnimationTransformChannel,
    side: AnimationKeyframeSide,
    raw: string
  ) {
    const doc = bindings.animationDocument[0]()
    const id = bindings.selectedAnimation[0]()
    const bone = bindings.snapshotEditTarget().bone
    const time = bindings.snapshotEditTarget().time
    if (!doc || !id || !bone || time == null || bindings.isElementLocked(bone)) return
    const clip = doc.animations[id]
    if (!clip) return
    if (getBoneKeyframeSideDetail(clip, bone, time, channel, side).kind === 'opaque') return
    const value = raw.trim() ? raw.trim() : null
    const nextClip = setBoneKeyframeChannelSide(clip, bone, time, channel, side, value, {
      materializeStart: true
    })
    bindings.applyAnimationDocument({
      ...doc,
      animations: { ...doc.animations, [id]: nextClip }
    })
    bindings.onAnimateSeek(time)
    bindings.emitState()
  }

  function updateSelectedKeyframeObjectField(
    channel: 'position' | 'rotation' | 'scale',
    field: 'lerp_mode' | 'pre' | 'post',
    raw: string
  ) {
    const doc = bindings.animationDocument[0]()
    const id = bindings.selectedAnimation[0]()
    const bone = bindings.snapshotEditTarget().bone
    const time = bindings.snapshotEditTarget().time
    if (!doc || !id || !bone || time == null || bindings.isElementLocked(bone)) return
    const clip = doc.animations[id]
    if (!clip) return
    const detail = getBoneKeyframeChannelDetail(clip, bone, time)[channel]
    const base = detail.object?.raw ? { ...detail.object.raw } : {}
    if (field === 'lerp_mode') {
      if (raw) base.lerp_mode = raw
      else delete base.lerp_mode
    } else {
      const trimmed = raw.trim()
      if (trimmed.startsWith('[')) {
        try {
          const parsed = JSON.parse(trimmed)
          if (Array.isArray(parsed) && parsed.length >= 3) base[field] = parsed
          else base[field] = trimmed
        } catch {
          base[field] = trimmed
        }
      } else {
        base[field] = trimmed
      }
    }
    const nextClip = setBoneKeyframeChannelRaw(
      clip,
      bone,
      time,
      channel,
      base as AnimationKeyframeValue,
      {
        materializeStart: true
      }
    )
    bindings.applyAnimationDocument({
      ...doc,
      animations: { ...doc.animations, [id]: nextClip }
    })
    bindings.onAnimateSeek(time)
    bindings.emitState()
  }

  function updateSelectedBoneRelativeTo(raw: string) {
    const doc = bindings.animationDocument[0]()
    const id = bindings.selectedAnimation[0]()
    const boneName = bindings.selectedBoneName[0]()
    if (!doc || !id || !boneName || bindings.isElementLocked(boneName)) return
    const clip = doc.animations[id]
    const channel = clip?.bones[boneName]
    if (!clip || !channel) return
    const trimmed = raw.trim()
    const extras = { ...(channel.extras ?? {}) }
    if (!trimmed) {
      delete extras.relative_to
    } else {
      try {
        const parsed = JSON.parse(trimmed) as unknown
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          bindings.animateStatus[1](
            'relative_to must be a JSON object, for example {"rotation":"entity"}.'
          )
          return
        }
        extras.relative_to = parsed
      } catch {
        bindings.animateStatus[1]('relative_to must be valid JSON.')
        return
      }
    }
    const nextClip = {
      ...clip,
      bones: {
        ...clip.bones,
        [boneName]: { ...channel, extras: Object.keys(extras).length > 0 ? extras : undefined }
      }
    }
    bindings.applyAnimationDocument({ ...doc, animations: { ...doc.animations, [id]: nextClip } })
    bindings.emitState()
  }

  function onAnimateClipChange(id: string) {
    bindings.selectedAnimation[1](id)
    bindings.selectedKeyframeTime[1](null)
    bindings.selectedKeyframeChannel[1]('rotation')
    bindings.selectedKeyframeSide[1]('post')
    bindings.selectedKeyframeFormat[1]('simple')
    bindings.selectedAnimationMarker[1](null)
    bindings.keyframeFormatWarning[1](null)
    bindings.selectedAnimateEvent[1](null)
    bindings.eventDraftValue[1]('')
    bindings.posedBoneNames[1]([])
    const doc = bindings.animationDocument[0]()
    const clip = doc?.animations[id]
    if (clip) {
      const inferred = inferredAnimationLength(clip)
      const length = clip.animation_length ?? inferred
      if (length > 0) bindings.animateLength[1](length)
    }
    const viewer = bindings.previewRef()?.getViewer?.() as ModelAnimationPreviewViewer | null
    viewer?.selectAnimation?.(id)
    const state = viewer?.getAnimationState?.()
    if (state) {
      const length = state.length > 0 ? state.length : bindings.resolvedAnimateDuration()
      let time = Math.max(0, state.time)
      if (clip?.loop === true && length > 0) time = time % length
      else if (length > 0) time = Math.min(time, length)
      bindings.animateTime[1](time)
      if (bindings.animatePlaying()) bindings.startAnimateTransport()
    } else if (viewer && id) {
      viewer.seekAnimation?.(id, bindings.animateTime[0]())
    }
    bindings.refreshAnimateOverlays()
    bindings.emitState()
  }

  function uniqueAnimationId(base: string, document: AnimationDocument): string {
    let id = base
    let suffix = 2
    while (document.animations[id]) id = `${base}_${suffix++}`
    return id
  }

  function copyRawAnimationValue(
    document: AnimationDocument,
    from: string,
    to: string,
    animations: Record<string, AnimationDocument['animations'][string]>
  ): AnimationDocument {
    const raw = document.rawAnimationValues
    if (!raw || !Object.prototype.hasOwnProperty.call(raw, from)) {
      return { ...document, animations }
    }
    return {
      ...document,
      animations,
      rawAnimationValues: { ...raw, [to]: raw[from] }
    }
  }

  return {
    onAnimateClipChange,
    uniqueAnimationId,
    copyRawAnimationValue,
    onAnimateDeleteSelectedChannel,
    onAnimateKeyframeFormatConfirm,
    onAnimateKeyframeFormatDialogOpenChange,
    onAnimateSelectKeyframeFormat,
    updateSelectedKeyframeSimpleAxis,
    updateSelectedKeyframeSimpleMolang,
    updateSelectedKeyframeSideAxis,
    updateSelectedKeyframeSideMolang,
    updateSelectedKeyframeObjectField,
    updateSelectedBoneRelativeTo
  }
}
