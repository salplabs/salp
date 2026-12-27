import type { Accessor, Signal } from '@solidjs/signals'
import {
  type AnimationChannelLane,
  type EditableBone,
  animationChannelLanes,
  canMaterializeBoneKeyframeChannel,
  removeAnimationBoneData,
  setBoneKeyframeChannelValue,
  type AnimationDocument,
  type AnimationKeyframeSide,
  type AnimationTransformChannel
} from '@salpland/editor-model'
import { jsonEquals } from '@salpland/json-source/jsonEquals'
import { adjacentStudioTime } from '~/utils/studioInteractions'
import type { ModelAnimationPreviewViewer } from '../modelAnimationBindingTypes'

type Context = {
  setEditTarget(target: {
    bone: string | null
    time: number | null
    channel: AnimationTransformChannel
  }): void
  snapshotEditTarget(): {
    bone: string | null
    time: number | null
    channel: AnimationTransformChannel
  }
  scrubSeekRaf: number | null
  scrubSeekPending: number | null
  previewRef: Accessor<{
    getViewer?: () => ModelAnimationPreviewViewer | null
    isReady?: () => boolean
  } | null>
  selectedAnimation: Signal<string | null>
  refreshAnimateOverlays: () => void
  clampAnimateTime: (time: number, length?: number) => number
  animateTime: Signal<number>
  posedBoneNames: Signal<string[]>
  selectedKeyframeTime: Signal<number | null>
  emitState: () => void
  clearSelectedAnimateEvent: () => void
  selectedAnimationMarker: Signal<{
    channel: AnimationTransformChannel
    time: number
    bones: string[]
  } | null>
  selectedKeyframeChannel: Signal<'position' | 'rotation' | 'scale'>
  animateChannelLanes: Accessor<AnimationChannelLane[]>
  animationDocument: Signal<AnimationDocument | null>
  bones: Accessor<EditableBone[]>
  isElementLocked: (bone: string, cube?: number | null, locator?: string | null) => boolean
  animateStatus: Signal<string | null>
  captureAnimationPoses: (onlyBones?: string[] | null) => Record<
    string,
    {
      position: [number, number, number]
      rotation: [number, number, number]
      scale: [number, number, number]
    }
  > | null
  applyAnimationDocument: (next: AnimationDocument) => void
  selectedBoneName: Signal<string | null>
  animateLength: Signal<number>
  selectedKeyframeSide: Signal<AnimationKeyframeSide>
  selectBone: (bone: EditableBone) => void
  selectedBoneGroup: Signal<string[]>
  selectedCubeIndex: Signal<number | null>
  selectedLocatorName: Signal<string | null>
  animateKeyframeTimes: Accessor<number[]>
  scrubResumePlayback: boolean
  animatePlaying: Accessor<boolean>
  startAnimateTransport: () => void
  stopAnimateTransport: () => void
}
export function createAnimationTimelineSelection(bindings: Context) {
  function flushScrubSeekRaf() {
    if (bindings.scrubSeekRaf != null) {
      cancelAnimationFrame(bindings.scrubSeekRaf)
      bindings.scrubSeekRaf = null
    }
    bindings.scrubSeekPending = null
  }

  function formatDelta(vec: [number, number, number] | null): string {
    if (!vec) return '—'
    const fmt = (n: number) => (Math.abs(n) < 1e-6 ? '0' : n.toFixed(2))
    return `${fmt(vec[0])}, ${fmt(vec[1])}, ${fmt(vec[2])}`
  }

  function applyViewerSeek(time: number) {
    const viewer = bindings.previewRef()?.getViewer?.() as ModelAnimationPreviewViewer | null
    const id = bindings.selectedAnimation[0]()
    if (viewer && id) viewer.seekAnimation?.(id, time)
    bindings.refreshAnimateOverlays()
  }

  function onAnimateSeek(time: number, options?: { select?: boolean; emit?: boolean }) {
    const clamped = bindings.clampAnimateTime(time)
    bindings.animateTime[1](clamped)
    bindings.posedBoneNames[1]([])
    if (options?.select) {
      bindings.setEditTarget({ ...bindings.snapshotEditTarget(), time: clamped })
      bindings.selectedKeyframeTime[1](clamped)
    }
    bindings.scrubSeekPending = clamped
    if (bindings.scrubSeekRaf == null) {
      bindings.scrubSeekRaf = requestAnimationFrame(() => {
        bindings.scrubSeekRaf = null
        const pending = bindings.scrubSeekPending
        bindings.scrubSeekPending = null
        if (pending != null) applyViewerSeek(pending)
      })
    }
    if (options?.emit) bindings.emitState()
  }

  function onAnimateSelectKeyframe(time: number | null) {
    bindings.clearSelectedAnimateEvent()
    if (time == null) {
      void (
        bindings.setEditTarget({ ...bindings.snapshotEditTarget(), time: null }),
        bindings.selectedKeyframeTime[1](null)
      )
      bindings.selectedAnimationMarker[1](null)
      bindings.refreshAnimateOverlays()
      bindings.emitState()
      return
    }
    // Clicking the active stamp again deselects it.
    const selectedKeyframeTimeValue1 = bindings.selectedKeyframeTime[0]()
    if (selectedKeyframeTimeValue1 != null && Math.abs(selectedKeyframeTimeValue1 - time) < 1e-6) {
      void (
        bindings.setEditTarget({ ...bindings.snapshotEditTarget(), time: null }),
        bindings.selectedKeyframeTime[1](null)
      )
      bindings.selectedAnimationMarker[1](null)
      bindings.refreshAnimateOverlays()
      bindings.emitState()
      return
    }
    bindings.selectedAnimationMarker[1](null)
    void (
      bindings.setEditTarget({ ...bindings.snapshotEditTarget(), time: time }),
      bindings.selectedKeyframeTime[1](time)
    )
    onAnimateSeek(time, { emit: true })
  }

  function onAnimateFocusKeyframe(time: number) {
    bindings.clearSelectedAnimateEvent()
    void (
      bindings.setEditTarget({ ...bindings.snapshotEditTarget(), time: time }),
      bindings.selectedKeyframeTime[1](time)
    )
    onAnimateSeek(time, { emit: true })
  }

  function onAnimateSelectPose(payload: {
    bone: string
    time: number
    channel?: AnimationTransformChannel
  }) {
    bindings.clearSelectedAnimateEvent()
    void (
      bindings.setEditTarget({ ...bindings.snapshotEditTarget(), time: payload.time }),
      bindings.selectedKeyframeTime[1](payload.time)
    )
    if (payload.channel) {
      bindings.setEditTarget({ ...bindings.snapshotEditTarget(), channel: payload.channel })
      bindings.selectedKeyframeChannel[1](payload.channel)
    }
    if (payload.channel && !bindings.selectedAnimationMarker[0]()) {
      const marker = bindings
        .animateChannelLanes()
        .find(lane => lane.channel === payload.channel)
        ?.markers.find(entry => Math.abs(entry.time - payload.time) < 1e-6)
      bindings.selectedAnimationMarker[1](
        marker
          ? { channel: payload.channel, time: payload.time, bones: [...marker.bones] }
          : { channel: payload.channel, time: payload.time, bones: [payload.bone] }
      )
    }
    selectAnimationChannel(payload.bone)
    onAnimateSeek(payload.time, { emit: true })
  }

  function onAnimateSelectMarker(
    marker: { channel: AnimationTransformChannel; time: number; bones: string[] } | null
  ) {
    bindings.selectedAnimationMarker[1](
      marker ? { channel: marker.channel, time: marker.time, bones: [...marker.bones] } : null
    )
    if (marker) {
      bindings.clearSelectedAnimateEvent()
      void (
        bindings.setEditTarget({ ...bindings.snapshotEditTarget(), time: marker.time }),
        bindings.selectedKeyframeTime[1](marker.time)
      )
    }
  }

  function onAnimateAddBone(bone: string) {
    const doc = bindings.animationDocument[0]()
    const id = bindings.selectedAnimation[0]()
    const time = bindings.selectedKeyframeTime[0]()
    const channel = bindings.selectedKeyframeChannel[0]()
    if (!doc || !id || time == null || !bindings.bones().some(entry => entry.name === bone)) return
    if (bindings.isElementLocked(bone)) {
      bindings.animateStatus[1](`${bone} is locked and cannot be added to the animation key.`)
      return
    }
    const clip = doc.animations[id]
    if (!clip || !canMaterializeBoneKeyframeChannel(clip, bone, time, channel, false)) {
      bindings.animateStatus[1](
        `${bone} already has unsupported or authored ${channel} data at this timestamp.`
      )
      return
    }
    const captured = bindings.captureAnimationPoses([bone])?.[bone]
    const value: [number, number, number] = captured?.[channel]
      ? [...captured[channel]]
      : channel === 'scale'
        ? [1, 1, 1]
        : [0, 0, 0]
    const nextClip = setBoneKeyframeChannelValue(clip, bone, time, channel, value, {
      materializeStart: true
    })
    if (jsonEquals(nextClip, clip)) return
    bindings.applyAnimationDocument({
      ...doc,
      animations: { ...doc.animations, [id]: nextClip }
    })
    const marker = animationChannelLanes(nextClip)
      .find(lane => lane.channel === channel)
      ?.markers.find(entry => Math.abs(entry.time - time) < 1e-6)
    bindings.selectedAnimationMarker[1](
      marker ? { channel, time, bones: [...marker.bones] } : { channel, time, bones: [bone] }
    )
    selectAnimationChannel(bone)
    onAnimateSeek(time, { emit: true })
    bindings.emitState()
  }

  function onAnimateRemoveAnimationBone(bone: string) {
    const doc = bindings.animationDocument[0]()
    const id = bindings.selectedAnimation[0]()
    const time = bindings.selectedKeyframeTime[0]()
    if (!doc || !id || time == null) return
    if (bindings.isElementLocked(bone)) {
      bindings.animateStatus[1](`${bone} is locked and cannot be removed from the animation.`)
      return
    }
    const clip = doc.animations[id]
    if (!clip) return
    const nextClip = removeAnimationBoneData(clip, bone)
    if (jsonEquals(nextClip, clip)) {
      bindings.animateStatus[1](`${bone} has unsupported animation data and was left unchanged.`)
      return
    }

    bindings.applyAnimationDocument({
      ...doc,
      animations: { ...doc.animations, [id]: nextClip }
    })

    const preferredChannels: AnimationTransformChannel[] = [
      bindings.selectedKeyframeChannel[0](),
      ...(['position', 'rotation', 'scale'] as AnimationTransformChannel[]).filter(
        channel => channel !== bindings.selectedKeyframeChannel[0]()
      )
    ]
    let replacement: { channel: AnimationTransformChannel; time: number; bones: string[] } | null =
      null
    for (const channel of preferredChannels) {
      const marker = animationChannelLanes(nextClip)
        .find(lane => lane.channel === channel)
        ?.markers.find(entry => Math.abs(entry.time - time) < 1e-6)
      if (!marker || marker.bones.length === 0) continue
      replacement = { channel, time, bones: [...marker.bones] }
      break
    }

    if (replacement) {
      void (
        bindings.setEditTarget({
          ...bindings.snapshotEditTarget(),
          channel: replacement.channel
        }),
        bindings.selectedKeyframeChannel[1](replacement.channel)
      )
      bindings.selectedAnimationMarker[1](replacement)
      void (
        bindings.setEditTarget({ ...bindings.snapshotEditTarget(), time: replacement.time }),
        bindings.selectedKeyframeTime[1](replacement.time)
      )
      selectAnimationChannel(replacement.bones[0]!)
      onAnimateSeek(replacement.time, { emit: true })
    } else {
      bindings.selectedAnimationMarker[1](null)
      void (
        bindings.setEditTarget({ ...bindings.snapshotEditTarget(), time: null }),
        bindings.selectedKeyframeTime[1](null)
      )
    }
    bindings.emitState()
  }

  function onAnimateSelectKeyframeChannel(channel: AnimationTransformChannel) {
    const doc = bindings.animationDocument[0]()
    const id = bindings.selectedAnimation[0]()
    const bone = bindings.selectedBoneName[0]()
    const time = bindings.selectedKeyframeTime[0]()
    const clip = doc && id ? doc.animations[id] : undefined
    const canMaterialize = !!doc && !!id && !!bone && time != null && !!clip
    const channelCanBeMaterialized =
      canMaterialize && clip && bone && time != null
        ? canMaterializeBoneKeyframeChannel(
            clip,
            bone,
            time,
            channel,
            bindings.isElementLocked(bone)
          )
        : false

    void (
      bindings.setEditTarget({ ...bindings.snapshotEditTarget(), channel: channel }),
      bindings.selectedKeyframeChannel[1](channel)
    )
    if (bone && time != null) {
      const marker = animationChannelLanes(clip ?? null)
        .find(lane => lane.channel === channel)
        ?.markers.find(entry => Math.abs(entry.time - time) < 1e-6)
      bindings.selectedAnimationMarker[1](
        marker ? { channel, time, bones: [...marker.bones] } : { channel, time, bones: [bone] }
      )
    }

    if (
      !canMaterialize ||
      !channelCanBeMaterialized ||
      !doc ||
      !id ||
      !bone ||
      time == null ||
      !clip
    ) {
      bindings.emitState()
      return
    }

    const captured = bindings.captureAnimationPoses([bone])?.[bone]
    const value: [number, number, number] = captured?.[channel]
      ? [...captured[channel]]
      : channel === 'scale'
        ? [1, 1, 1]
        : [0, 0, 0]
    const nextClip = setBoneKeyframeChannelValue(clip, bone, time, channel, value, {
      materializeStart: true
    })
    if (jsonEquals(nextClip, clip)) {
      bindings.emitState()
      return
    }
    bindings.applyAnimationDocument({
      ...doc,
      animations: { ...doc.animations, [id]: nextClip }
    })
    bindings.animateLength[1](Math.max(bindings.animateLength[0](), nextClip.animation_length ?? 0))
    const marker = animationChannelLanes(nextClip)
      .find(lane => lane.channel === channel)
      ?.markers.find(entry => Math.abs(entry.time - time) < 1e-6)
    bindings.selectedAnimationMarker[1](
      marker ? { channel, time, bones: [...marker.bones] } : { channel, time, bones: [bone] }
    )
    onAnimateSeek(time)
    bindings.emitState()
  }

  function onAnimateSelectKeyframeSide(side: AnimationKeyframeSide) {
    bindings.selectedKeyframeSide[1](side)
    bindings.emitState()
  }

  function selectAnimationChannel(name: string) {
    bindings.setEditTarget({ ...bindings.snapshotEditTarget(), bone: name })
    const bone = bindings.bones().find(entry => entry.name === name)
    if (bone) bindings.selectBone(bone)
    else {
      // Keep orphaned animation channels inspectable after a geometry bone is
      // deleted; the channel remains editable as raw animation data.
      bindings.selectedBoneName[1](name)
      bindings.selectedBoneGroup[1]([name])
      bindings.selectedCubeIndex[1](null)
      bindings.selectedLocatorName[1](null)
      bindings.emitState()
    }
  }

  function clearSelectedKeyframe() {
    onAnimateSelectKeyframe(null)
  }

  function navigateAnimateKeyframe(direction: 'previous' | 'next') {
    const times = bindings.animateKeyframeTimes()
    if (times.length === 0) return
    const focus = bindings.selectedKeyframeTime[0]() ?? bindings.animateTime[0]()
    const target = adjacentStudioTime(times, focus, direction)
    if (target === null) return
    onAnimateSelectKeyframe(target)
  }

  function onAnimateScrubStart() {
    const animatePlayingValue2 = bindings.animatePlaying()
    bindings.scrubResumePlayback = animatePlayingValue2
    if (animatePlayingValue2) {
      const id = bindings.selectedAnimation[0]()
      const viewer = bindings.previewRef()?.getViewer?.() as ModelAnimationPreviewViewer | null
      // Freeze for scrub without clearing the clip's play toggle.
      bindings.stopAnimateTransport()
      if (id) viewer?.pauseAnimation?.(id)
    }
  }

  function onAnimateScrubEnd() {
    flushScrubSeekRaf()
    applyViewerSeek(bindings.animateTime[0]())
    bindings.emitState()
    if (bindings.scrubResumePlayback) {
      bindings.scrubResumePlayback = false
      const id = bindings.selectedAnimation[0]()
      const viewer = bindings.previewRef()?.getViewer?.() as ModelAnimationPreviewViewer | null
      if (id) {
        viewer?.playAnimation?.(id, { exclusive: false })
        bindings.startAnimateTransport()
      }
    }
  }

  return {
    onAnimateSeek,
    flushScrubSeekRaf,
    formatDelta,
    onAnimateSelectKeyframe,
    onAnimateFocusKeyframe,
    onAnimateSelectPose,
    onAnimateSelectMarker,
    onAnimateAddBone,
    onAnimateRemoveAnimationBone,
    onAnimateSelectKeyframeChannel,
    onAnimateSelectKeyframeSide,
    clearSelectedKeyframe,
    navigateAnimateKeyframe,
    onAnimateScrubStart,
    onAnimateScrubEnd
  }
}
