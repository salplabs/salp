import type { Accessor, Setter } from '@solidjs/signals'
import { createEffect, createMemo, createSignal, untrack } from '@solidjs/signals'
import {
  type EditableBone,
  animationChannelLanes,
  animationEventRows,
  animationEventTimes,
  animationEvents,
  evaluateKeyframePreview,
  eventValueText,
  getBoneKeyframeChannelDetail,
  getBoneKeyframeDelta,
  getBoneKeyframeSideDetail,
  inferredAnimationLength,
  keyframeTimesFromClip,
  eventDraftBoolean as readEventDraftBoolean,
  eventDraftField as readEventDraftField,
  updateEventDraftBoolean as writeEventDraftBoolean,
  updateEventDraftField as writeEventDraftField,
  type AnimationDocument,
  type AnimationEventTrackName,
  type AnimationEventValue,
  type AnimationKeyframeFormat,
  type AnimationKeyframeSide,
  type AnimationTransformChannel
} from '@salplabs/editor-model'
import { createAnimationOverlayController } from '../animationOverlayController'
import type { ModelAnimationPreviewViewer, OnionMode } from '../modelAnimationBindingTypes'
import type { ModelResource } from '../modelEditorResource'
import { useAnimationTransport } from './useAnimationTransport'
import type { ModelSidePanel } from './useModelSelectionState'

type Context = {
  playingAnimationIds: Accessor<string[]>
  setPlayingAnimationIds: Setter<string[]>
  pausedAnimationIds: Accessor<string[]>
  setPausedAnimationIds: Setter<string[]>
  modelResource: Accessor<ModelResource | null | undefined>
  selectedAnimation: Accessor<string | null>
  animationDocument: Accessor<AnimationDocument | null>
  clipOptionsTarget: Accessor<string | null>
  bones: Accessor<EditableBone[]>
  isElementLocked: (bone: string, cube?: number | null, locator?: string | null) => boolean
  selectedBoneName: Accessor<string | null>
  selectedKeyframeTime: Accessor<number | null>
  setSelectedKeyframeTime: Setter<number | null>
  selectedKeyframeChannel: Accessor<'position' | 'rotation' | 'scale'>
  eventDraftValue: Accessor<string>
  writeEventDraftValue: Setter<string>
  setSelectedAnimationMarker: Setter<{
    channel: AnimationTransformChannel
    time: number
    bones: string[]
  } | null>
  setSelectedAnimateEvent: Setter<{ track: AnimationEventTrackName; time: number } | null>
  writeEventDraftTrack: Setter<'particle_effects' | 'sound_effects' | 'timeline'>
  writeEventDraftTime: Setter<string>
  onAnimateSeek: (time: number, options?: { select?: boolean; emit?: boolean }) => void
  animateLength: Accessor<number>
  setAnimateLength: Setter<number>
  sidePanel: Accessor<ModelSidePanel>
  previewRef: Accessor<{
    getViewer?: () => ModelAnimationPreviewViewer | null
    isReady?: () => boolean
  } | null>
  animateTime: Accessor<number>
  setAnimateTime: Setter<number>
  emitState: () => void
  selectedKeyframeSide: Accessor<AnimationKeyframeSide>
  setSelectedKeyframeFormat: Setter<AnimationKeyframeFormat>
  setKeyframeFormatWarning: Setter<string | null>
}
export function createAnimationViewState(bindings: Context) {
  const animationDirty = createMemo(
    () => bindings.modelResource()?.value.value?.animationDirty ?? false
  )
  /** Gizmo used while Animate mode is active (W/E/R do not leave Animate). */
  const [, setAnimatePoseTool] = createSignal<'move' | 'rotate' | 'scale'>('rotate')
  /** Bones posed in the viewport since the last keyframe / seek reload. */
  const [posedBoneNames, setPosedBoneNames] = createSignal<string[]>([])

  const activeAnimateClip = createMemo(() => {
    const id = bindings.selectedAnimation()
    const doc = bindings.animationDocument()
    return id && doc ? (doc.animations[id] ?? null) : null
  })

  const clipOptionsClip = createMemo(() => {
    const id = bindings.clipOptionsTarget()
    const animationDocumentValue1 = bindings.animationDocument()
    return id && animationDocumentValue1 ? (animationDocumentValue1.animations[id] ?? null) : null
  })

  const clipOptionsMinimumLength = createMemo(() => {
    const clip = clipOptionsClip()
    return clip ? Math.max(0, keyframeTimesFromClip(clip).at(-1) ?? 0) : 0
  })

  function shortClipLabel(id: string): string {
    return id.replace(/^animation\./, '')
  }

  const animateKeyframeTimes = createMemo(() => {
    const clip = activeAnimateClip()
    return clip ? keyframeTimesFromClip(clip) : []
  })

  const animateChannelLanes = createMemo(() => animationChannelLanes(activeAnimateClip()))

  const animateBoneOptions = createMemo(() =>
    bindings.bones().map(bone => ({
      name: bone.name,
      locked: bindings.isElementLocked(bone.name)
    }))
  )

  const animatePoseDetails = createMemo(() => {
    const details = new Map<string, { bone: string; time: number; channels: Set<string> }>()
    for (const lane of animateChannelLanes()) {
      for (const marker of lane.markers) {
        for (const bone of marker.bones) {
          const key = `${bone}:${marker.time}`
          const detail = details.get(key) ?? {
            bone,
            time: marker.time,
            channels: new Set<string>()
          }
          detail.channels.add(lane.channel)
          details.set(key, detail)
        }
      }
    }
    return [...details.values()]
      .sort((a, b) => a.time - b.time || a.bone.localeCompare(b.bone))
      .map(detail => ({
        bone: detail.bone,
        time: detail.time,
        channels: [...detail.channels],
        preferredChannel: [...detail.channels].find(
          channel => channel === 'position' || channel === 'rotation' || channel === 'scale'
        ) as AnimationTransformChannel | undefined,
        locked: bindings.isElementLocked(detail.bone)
      }))
  })

  const animateSelectedPose = createMemo(() =>
    bindings.selectedBoneName() && bindings.selectedKeyframeTime() != null
      ? {
          bone: bindings.selectedBoneName(),
          time: bindings.selectedKeyframeTime(),
          channel: bindings.selectedKeyframeChannel()
        }
      : null
  )

  const animateEventTimes = createMemo(() => animationEventTimes(activeAnimateClip()))
  const animateEvents = createMemo(() => animationEvents(activeAnimateClip()))
  const animateEventRows = createMemo(() => animationEventRows(activeAnimateClip()))

  function eventDraftField(name: string): string {
    return readEventDraftField(bindings.eventDraftValue(), name)
  }

  function updateEventDraftField(name: string, raw: string) {
    bindings.writeEventDraftValue(writeEventDraftField(bindings.eventDraftValue(), name, raw))
  }

  function eventDraftBoolean(name: string): boolean {
    return readEventDraftBoolean(bindings.eventDraftValue(), name)
  }

  function updateEventDraftBoolean(name: string, value: boolean) {
    bindings.writeEventDraftValue(writeEventDraftBoolean(bindings.eventDraftValue(), name, value))
  }

  function selectAnimateEvent(event: {
    track: AnimationEventTrackName
    time: number
    value: AnimationEventValue
  }) {
    bindings.setSelectedAnimationMarker(null)
    bindings.setSelectedAnimateEvent({ track: event.track, time: event.time })
    bindings.writeEventDraftTrack(event.track)
    bindings.writeEventDraftTime(String(event.time))
    bindings.writeEventDraftValue(eventValueText(event.value))
    bindings.setSelectedKeyframeTime(null)
    bindings.onAnimateSeek(event.time, { emit: true })
  }

  const resolvedAnimateDuration = createMemo(() => {
    const animateLengthValue2 = bindings.animateLength()
    if (animateLengthValue2 > 0) return animateLengthValue2
    const clip = activeAnimateClip()
    if (clip) {
      const inferred = inferredAnimationLength(clip)
      if (inferred > 0) return inferred
    }
    // Empty clips still need a scrubbable range so timestamps can be added.
    return bindings.sidePanel() === 'animate' ? 1 : 0
  })

  const selectedKeyframeDelta = createMemo(() => {
    const clip = activeAnimateClip()
    const bone = bindings.selectedBoneName()
    const time = bindings.selectedKeyframeTime()
    if (!clip || !bone || time == null) return null
    return getBoneKeyframeDelta(clip, bone, time)
  })

  const [onionEnabled, writeOnionEnabled] = createSignal(false)
  const [onionMode, writeOnionMode] = createSignal<OnionMode>('neighbors')
  const [onionOpacity, writeOnionOpacity] = createSignal(0.45)
  const [onionKeyedBonesOnly, writeOnionKeyedBonesOnly] = createSignal(true)

  const animationOverlays = createAnimationOverlayController(() => ({
    viewer: bindings.previewRef()?.getViewer?.() as ModelAnimationPreviewViewer | null,
    id: bindings.selectedAnimation(),
    clip: activeAnimateClip(),
    active: bindings.sidePanel() === 'animate',
    selectedTime: bindings.selectedKeyframeTime(),
    time: bindings.animateTime(),
    enabled: onionEnabled(),
    mode: onionMode(),
    opacity: onionOpacity(),
    keyedBonesOnly: onionKeyedBonesOnly()
  }))
  function refreshAnimateOverlays() {
    animationOverlays.refresh()
  }
  createEffect(
    () => [onionEnabled(), onionMode(), onionOpacity(), onionKeyedBonesOnly()],
    () => untrack(refreshAnimateOverlays),
    { defer: true }
  )

  const animationTransport = useAnimationTransport({
    selectedAnimation: bindings.selectedAnimation,
    playingAnimationIds: bindings.playingAnimationIds,
    setPlayingAnimationIds: bindings.setPlayingAnimationIds,
    pausedAnimationIds: bindings.pausedAnimationIds,
    setPausedAnimationIds: bindings.setPausedAnimationIds,
    animateTime: bindings.animateTime,
    setAnimateTime: bindings.setAnimateTime,
    setAnimateLength: bindings.setAnimateLength,
    activeClip: () => activeAnimateClip(),
    duration: () => resolvedAnimateDuration(),
    getViewer: () => bindings.previewRef()?.getViewer?.() as ModelAnimationPreviewViewer | null,
    shouldRefreshOnTick: () => onionEnabled(),
    onRefresh: () => refreshAnimateOverlays(),
    onChange: () => bindings.emitState()
  })
  const {
    animatePlaying,
    timelinePlayhead,
    stopViewerAnimation,
    stopAnimateTransport,
    startAnimateTransport,
    clampAnimateTime,
    isClipMarkedPlaying,
    isClipPaused,
    pauseSelectedAnimation,
    resumeSelectedAnimation,
    stopAnimationClip,
    stopSelectedAnimation
  } = animationTransport

  const selectedKeyframeDetail = createMemo(() => {
    const clip = activeAnimateClip()
    const bone = bindings.selectedBoneName()
    const time = bindings.selectedKeyframeTime()
    if (!clip || !bone || time == null) return null
    return getBoneKeyframeChannelDetail(clip, bone, time)
  })

  const selectedKeyframeChannelDetail = createMemo(() => {
    const detail = selectedKeyframeDetail()
    return detail ? detail[bindings.selectedKeyframeChannel()] : null
  })

  const selectedKeyframeSideDetail = createMemo(() => {
    const clip = activeAnimateClip()
    const bone = bindings.selectedBoneName()
    const time = bindings.selectedKeyframeTime()
    if (!clip || !bone || time == null) return null
    return getBoneKeyframeSideDetail(
      clip,
      bone,
      time,
      bindings.selectedKeyframeChannel(),
      bindings.selectedKeyframeSide()
    )
  })

  const selectedBoneRelativeTo = createMemo(() => {
    const value = activeAnimateClip()?.bones[bindings.selectedBoneName() ?? '']?.extras?.relative_to
    return value && typeof value === 'object' && !Array.isArray(value) ? JSON.stringify(value) : ''
  })

  const selectedKeyframeSideEval = createMemo(() => {
    const raw = selectedKeyframeSideDetail()?.raw
    return raw == null
      ? null
      : evaluateKeyframePreview(raw, bindings.selectedKeyframeTime() ?? bindings.animateTime())
  })

  createEffect(
    () => [
      activeAnimateClip(),
      bindings.selectedKeyframeTime(),
      bindings.selectedKeyframeChannel()
    ],
    () =>
      untrack(() => {
        bindings.setSelectedKeyframeFormat(selectedKeyframeChannelDetail()?.format ?? 'simple')
        bindings.setKeyframeFormatWarning(null)
      }),
    { defer: false }
  )

  createEffect(
    () => bindings.selectedAnimation(),
    (id, previous) =>
      untrack(() => {
        if (id === previous) return
        bindings.setSelectedAnimationMarker(null)
        bindings.setSelectedKeyframeFormat('simple')
        bindings.setKeyframeFormatWarning(null)
      }),
    { defer: true }
  )

  return {
    animationDirty,
    setAnimatePoseTool,
    posedBoneNames,
    setPosedBoneNames,
    activeAnimateClip,
    clipOptionsClip,
    clipOptionsMinimumLength,
    shortClipLabel,
    animateKeyframeTimes,
    animateChannelLanes,
    animateBoneOptions,
    animatePoseDetails,
    animateSelectedPose,
    animateEventTimes,
    animateEvents,
    animateEventRows,
    eventDraftField,
    updateEventDraftField,
    eventDraftBoolean,
    updateEventDraftBoolean,
    selectAnimateEvent,
    resolvedAnimateDuration,
    selectedKeyframeDelta,
    onionEnabled,
    writeOnionEnabled,
    onionMode,
    writeOnionMode,
    onionOpacity,
    writeOnionOpacity,
    onionKeyedBonesOnly,
    writeOnionKeyedBonesOnly,
    animationOverlays,
    refreshAnimateOverlays,
    animatePlaying,
    timelinePlayhead,
    stopViewerAnimation,
    stopAnimateTransport,
    startAnimateTransport,
    clampAnimateTime,
    isClipMarkedPlaying,
    isClipPaused,
    pauseSelectedAnimation,
    resumeSelectedAnimation,
    stopAnimationClip,
    stopSelectedAnimation,
    selectedKeyframeDetail,
    selectedKeyframeChannelDetail,
    selectedKeyframeSideDetail,
    selectedBoneRelativeTo,
    selectedKeyframeSideEval
  }
}
