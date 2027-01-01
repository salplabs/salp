import { createSignal } from '@solidjs/signals'

import type {
  AnimationEventTrackName,
  AnimationKeyframeFormat,
  AnimationKeyframeSide,
  AnimationTransformChannel
} from '@salplabs/editor-model'
import type { PendingKeyframeFormatConversion } from '../modelAnimationBindingTypes'

/** Timeline and keyframe selection refs share one owner for each binding. */
export function createAnimationBindingState(initialTime: unknown) {
  const [timelineZoom, setTimelineZoom] = createSignal(1)
  const [timelinePoseExpanded, setTimelinePoseExpanded] = createSignal(true)
  const [timelineEventsExpanded, setTimelineEventsExpanded] = createSignal(true)

  const [animationImportPath, writeAnimationImportPath] = createSignal<string | null>(null)
  /** Clips contributing to the additive stack (Blockbench-style). */
  const [playingAnimationIds, setPlayingAnimationIds] = createSignal<string[]>([])
  /** Clips in the stack whose transport is intentionally paused. */
  const [pausedAnimationIds, setPausedAnimationIds] = createSignal<string[]>([])
  /** Selected clip playhead (seconds). */
  const [animateTime, setAnimateTime] = createSignal(
    typeof initialTime === 'number' ? initialTime : 0
  )
  const [animateLength, setAnimateLength] = createSignal(0)
  const [animatePlaybackSpeed, writeAnimatePlaybackSpeed] = createSignal(1)
  const [selectedKeyframeTime, setSelectedKeyframeTime] = createSignal<number | null>(null)
  const [selectedKeyframeChannel, setSelectedKeyframeChannel] =
    createSignal<AnimationTransformChannel>('rotation')
  const [selectedKeyframeSide, setSelectedKeyframeSide] =
    createSignal<AnimationKeyframeSide>('post')
  const [selectedKeyframeFormat, setSelectedKeyframeFormat] =
    createSignal<AnimationKeyframeFormat>('simple')
  const [selectedAnimationMarker, setSelectedAnimationMarker] = createSignal<{
    channel: AnimationTransformChannel
    time: number
    bones: string[]
  } | null>(null)
  const [keyframeFormatWarning, setKeyframeFormatWarning] = createSignal<string | null>(null)
  const [keyframeFormatConfirmOpen, setKeyframeFormatConfirmOpen] = createSignal(false)
  const [pendingKeyframeFormatConversion, setPendingKeyframeFormatConversion] =
    createSignal<PendingKeyframeFormatConversion | null>(null)
  const [eventDraftTrack, writeEventDraftTrack] = createSignal<AnimationEventTrackName>('timeline')
  const [eventDraftTime, writeEventDraftTime] = createSignal('0')
  const [eventDraftValue, writeEventDraftValue] = createSignal('')
  const [selectedAnimateEvent, setSelectedAnimateEvent] = createSignal<{
    track: AnimationEventTrackName
    time: number
  } | null>(null)
  const [clipOptionsOpen, writeClipOptionsOpen] = createSignal(false)
  const [clipOptionsTarget, setClipOptionsTarget] = createSignal<string | null>(null)
  return {
    timelineZoom,
    setTimelineZoom,
    timelinePoseExpanded,
    setTimelinePoseExpanded,
    timelineEventsExpanded,
    setTimelineEventsExpanded,
    animationImportPath,
    writeAnimationImportPath,
    playingAnimationIds,
    setPlayingAnimationIds,
    pausedAnimationIds,
    setPausedAnimationIds,
    animateTime,
    setAnimateTime,
    animateLength,
    setAnimateLength,
    animatePlaybackSpeed,
    writeAnimatePlaybackSpeed,
    selectedKeyframeTime,
    setSelectedKeyframeTime,
    selectedKeyframeChannel,
    setSelectedKeyframeChannel,
    selectedKeyframeSide,
    setSelectedKeyframeSide,
    selectedKeyframeFormat,
    setSelectedKeyframeFormat,
    selectedAnimationMarker,
    setSelectedAnimationMarker,
    keyframeFormatWarning,
    setKeyframeFormatWarning,
    keyframeFormatConfirmOpen,
    setKeyframeFormatConfirmOpen,
    pendingKeyframeFormatConversion,
    setPendingKeyframeFormatConversion,
    eventDraftTrack,
    writeEventDraftTrack,
    eventDraftTime,
    writeEventDraftTime,
    eventDraftValue,
    writeEventDraftValue,
    selectedAnimateEvent,
    setSelectedAnimateEvent,
    clipOptionsOpen,
    writeClipOptionsOpen,
    clipOptionsTarget,
    setClipOptionsTarget
  }
}
