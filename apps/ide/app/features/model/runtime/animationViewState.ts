import type { Accessor, Signal } from '@solidjs/signals'
import { untrack } from '@solidjs/signals'
import { createEffect } from '@solidjs/signals'
import { createMemo as computed, createSignal as ref } from '@solidjs/signals'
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
} from '@salpland/editor-model'
import { createAnimationOverlayController } from '../animationOverlayController'
import type { ModelAnimationPreviewViewer, OnionMode } from '../modelAnimationBindingTypes'
import type { ModelResource } from '../modelEditorResource'
import { useAnimationTransport } from './useAnimationTransport'
import type { ModelSidePanel } from './useModelSelectionState'

type Context = {
  playingAnimationIds: Signal<string[]>
  pausedAnimationIds: Signal<string[]>
  modelResource: Accessor<ModelResource | null | undefined>
  selectedAnimation: Signal<string | null>
  animationDocument: Signal<AnimationDocument | null>
  clipOptionsTarget: Signal<string | null>
  bones: Accessor<EditableBone[]>
  isElementLocked: (bone: string, cube?: number | null, locator?: string | null) => boolean
  selectedBoneName: Signal<string | null>
  selectedKeyframeTime: Signal<number | null>
  selectedKeyframeChannel: Signal<'position' | 'rotation' | 'scale'>
  eventDraftValue: Signal<string>
  selectedAnimationMarker: Signal<{
    channel: AnimationTransformChannel
    time: number
    bones: string[]
  } | null>
  selectedAnimateEvent: Signal<{ track: AnimationEventTrackName; time: number } | null>
  eventDraftTrack: Signal<'particle_effects' | 'sound_effects' | 'timeline'>
  eventDraftTime: Signal<string>
  onAnimateSeek: (time: number, options?: { select?: boolean; emit?: boolean }) => void
  animateLength: Signal<number>
  sidePanel: Signal<ModelSidePanel>
  previewRef: Accessor<{
    getViewer?: () => ModelAnimationPreviewViewer | null
    isReady?: () => boolean
  } | null>
  animateTime: Signal<number>
  emitState: () => void
  selectedKeyframeSide: Signal<AnimationKeyframeSide>
  selectedKeyframeFormat: Signal<AnimationKeyframeFormat>
  keyframeFormatWarning: Signal<string | null>
}
export function createAnimationViewState(bindings: Context) {
  const animationDirty = computed(
    () => bindings.modelResource()?.value.value?.animationDirty ?? false
  )
  /** Gizmo used while Animate mode is active (W/E/R do not leave Animate). */
  const animatePoseTool = ref<'move' | 'rotate' | 'scale'>('rotate')
  /** Bones posed in the viewport since the last keyframe / seek reload. */
  const posedBoneNames = ref<string[]>([])

  const activeAnimateClip = computed(() => {
    const id = bindings.selectedAnimation[0]()
    const doc = bindings.animationDocument[0]()
    return id && doc ? (doc.animations[id] ?? null) : null
  })

  const clipOptionsClip = computed(() => {
    const id = bindings.clipOptionsTarget[0]()
    const animationDocumentValue1 = bindings.animationDocument[0]()
    return id && animationDocumentValue1 ? (animationDocumentValue1.animations[id] ?? null) : null
  })

  const clipOptionsMinimumLength = computed(() => {
    const clip = clipOptionsClip()
    return clip ? Math.max(0, keyframeTimesFromClip(clip).at(-1) ?? 0) : 0
  })

  function shortClipLabel(id: string): string {
    return id.replace(/^animation\./, '')
  }

  const animateKeyframeTimes = computed(() => {
    const clip = activeAnimateClip()
    return clip ? keyframeTimesFromClip(clip) : []
  })

  const animateChannelLanes = computed(() => animationChannelLanes(activeAnimateClip()))

  const animateBoneOptions = computed(() =>
    bindings.bones().map(bone => ({
      name: bone.name,
      locked: bindings.isElementLocked(bone.name)
    }))
  )

  const animatePoseDetails = computed(() => {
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

  const animateSelectedPose = computed(() =>
    bindings.selectedBoneName[0]() && bindings.selectedKeyframeTime[0]() != null
      ? {
          bone: bindings.selectedBoneName[0](),
          time: bindings.selectedKeyframeTime[0](),
          channel: bindings.selectedKeyframeChannel[0]()
        }
      : null
  )

  const animateEventTimes = computed(() => animationEventTimes(activeAnimateClip()))
  const animateEvents = computed(() => animationEvents(activeAnimateClip()))
  const animateEventRows = computed(() => animationEventRows(activeAnimateClip()))

  function eventDraftField(name: string): string {
    return readEventDraftField(bindings.eventDraftValue[0](), name)
  }

  function updateEventDraftField(name: string, raw: string) {
    bindings.eventDraftValue[1](writeEventDraftField(bindings.eventDraftValue[0](), name, raw))
  }

  function eventDraftBoolean(name: string): boolean {
    return readEventDraftBoolean(bindings.eventDraftValue[0](), name)
  }

  function updateEventDraftBoolean(name: string, value: boolean) {
    bindings.eventDraftValue[1](writeEventDraftBoolean(bindings.eventDraftValue[0](), name, value))
  }

  function selectAnimateEvent(event: {
    track: AnimationEventTrackName
    time: number
    value: AnimationEventValue
  }) {
    bindings.selectedAnimationMarker[1](null)
    bindings.selectedAnimateEvent[1]({ track: event.track, time: event.time })
    bindings.eventDraftTrack[1](event.track)
    bindings.eventDraftTime[1](String(event.time))
    bindings.eventDraftValue[1](eventValueText(event.value))
    bindings.selectedKeyframeTime[1](null)
    bindings.onAnimateSeek(event.time, { emit: true })
  }

  const resolvedAnimateDuration = computed(() => {
    const animateLengthValue2 = bindings.animateLength[0]()
    if (animateLengthValue2 > 0) return animateLengthValue2
    const clip = activeAnimateClip()
    if (clip) {
      const inferred = inferredAnimationLength(clip)
      if (inferred > 0) return inferred
    }
    // Empty clips still need a scrubbable range so timestamps can be added.
    return bindings.sidePanel[0]() === 'animate' ? 1 : 0
  })

  const selectedKeyframeDelta = computed(() => {
    const clip = activeAnimateClip()
    const bone = bindings.selectedBoneName[0]()
    const time = bindings.selectedKeyframeTime[0]()
    if (!clip || !bone || time == null) return null
    return getBoneKeyframeDelta(clip, bone, time)
  })

  const onionEnabled = ref(false)
  const onionMode = ref<OnionMode>('neighbors')
  const onionOpacity = ref(0.45)
  const onionKeyedBonesOnly = ref(true)

  const animationOverlays = createAnimationOverlayController(() => ({
    viewer: bindings.previewRef()?.getViewer?.() as ModelAnimationPreviewViewer | null,
    id: bindings.selectedAnimation[0](),
    clip: activeAnimateClip(),
    active: bindings.sidePanel[0]() === 'animate',
    selectedTime: bindings.selectedKeyframeTime[0](),
    time: bindings.animateTime[0](),
    enabled: onionEnabled[0](),
    mode: onionMode[0](),
    opacity: onionOpacity[0](),
    keyedBonesOnly: onionKeyedBonesOnly[0]()
  }))
  function refreshAnimateOverlays() {
    animationOverlays.refresh()
  }
  createEffect(
    () => [onionEnabled[0](), onionMode[0](), onionOpacity[0](), onionKeyedBonesOnly[0]()],
    () => untrack(refreshAnimateOverlays),
    { defer: true }
  )

  const animationTransport = useAnimationTransport({
    selectedAnimation: bindings.selectedAnimation,
    playingAnimationIds: bindings.playingAnimationIds,
    pausedAnimationIds: bindings.pausedAnimationIds,
    animateTime: bindings.animateTime,
    animateLength: bindings.animateLength,
    activeClip: () => activeAnimateClip(),
    duration: () => resolvedAnimateDuration(),
    getViewer: () => bindings.previewRef()?.getViewer?.() as ModelAnimationPreviewViewer | null,
    shouldRefreshOnTick: () => onionEnabled[0](),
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

  const selectedKeyframeDetail = computed(() => {
    const clip = activeAnimateClip()
    const bone = bindings.selectedBoneName[0]()
    const time = bindings.selectedKeyframeTime[0]()
    if (!clip || !bone || time == null) return null
    return getBoneKeyframeChannelDetail(clip, bone, time)
  })

  const selectedKeyframeChannelDetail = computed(() => {
    const detail = selectedKeyframeDetail()
    return detail ? detail[bindings.selectedKeyframeChannel[0]()] : null
  })

  const selectedKeyframeSideDetail = computed(() => {
    const clip = activeAnimateClip()
    const bone = bindings.selectedBoneName[0]()
    const time = bindings.selectedKeyframeTime[0]()
    if (!clip || !bone || time == null) return null
    return getBoneKeyframeSideDetail(
      clip,
      bone,
      time,
      bindings.selectedKeyframeChannel[0](),
      bindings.selectedKeyframeSide[0]()
    )
  })

  const selectedBoneRelativeTo = computed(() => {
    const value =
      activeAnimateClip()?.bones[bindings.selectedBoneName[0]() ?? '']?.extras?.relative_to
    return value && typeof value === 'object' && !Array.isArray(value) ? JSON.stringify(value) : ''
  })

  const selectedKeyframeSideEval = computed(() => {
    const raw = selectedKeyframeSideDetail()?.raw
    return raw == null
      ? null
      : evaluateKeyframePreview(
          raw,
          bindings.selectedKeyframeTime[0]() ?? bindings.animateTime[0]()
        )
  })

  createEffect(
    () => [
      activeAnimateClip(),
      bindings.selectedKeyframeTime[0](),
      bindings.selectedKeyframeChannel[0]()
    ],
    () =>
      untrack(() => {
        bindings.selectedKeyframeFormat[1](selectedKeyframeChannelDetail()?.format ?? 'simple')
        bindings.keyframeFormatWarning[1](null)
      }),
    { defer: false }
  )

  createEffect(
    () => bindings.selectedAnimation[0](),
    (id, previous) =>
      untrack(() => {
        if (id === previous) return
        bindings.selectedAnimationMarker[1](null)
        bindings.selectedKeyframeFormat[1]('simple')
        bindings.keyframeFormatWarning[1](null)
      }),
    { defer: true }
  )

  return {
    animationDirty,
    animatePoseTool,
    posedBoneNames,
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
    onionMode,
    onionOpacity,
    onionKeyedBonesOnly,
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
