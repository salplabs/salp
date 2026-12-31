import { createSignal as ref } from '@solidjs/signals'

import type {
  AnimationEventTrackName,
  AnimationKeyframeFormat,
  AnimationKeyframeSide,
  AnimationTransformChannel
} from '@salplabs/editor-model'
import type { PendingKeyframeFormatConversion } from '../modelAnimationBindingTypes'

/** Timeline and keyframe selection refs share one owner for each binding. */
export function createAnimationBindingState(initialTime: unknown) {
  const timelineZoom = ref(1)
  const timelinePoseExpanded = ref(true)
  const timelineEventsExpanded = ref(true)

  const animationImportPath = ref<string | null>(null)
  /** Clips contributing to the additive stack (Blockbench-style). */
  const playingAnimationIds = ref<string[]>([])
  /** Clips in the stack whose transport is intentionally paused. */
  const pausedAnimationIds = ref<string[]>([])
  /** Selected clip playhead (seconds). */
  const animateTime = ref(typeof initialTime === 'number' ? initialTime : 0)
  const animateLength = ref(0)
  const animatePlaybackSpeed = ref(1)
  const selectedKeyframeTime = ref<number | null>(null)
  const selectedKeyframeChannel = ref<AnimationTransformChannel>('rotation')
  const selectedKeyframeSide = ref<AnimationKeyframeSide>('post')
  const selectedKeyframeFormat = ref<AnimationKeyframeFormat>('simple')
  const selectedAnimationMarker = ref<{
    channel: AnimationTransformChannel
    time: number
    bones: string[]
  } | null>(null)
  const keyframeFormatWarning = ref<string | null>(null)
  const keyframeFormatConfirmOpen = ref(false)
  const pendingKeyframeFormatConversion = ref<PendingKeyframeFormatConversion | null>(null)
  const eventDraftTrack = ref<AnimationEventTrackName>('timeline')
  const eventDraftTime = ref('0')
  const eventDraftValue = ref('')
  const selectedAnimateEvent = ref<{ track: AnimationEventTrackName; time: number } | null>(null)
  const clipOptionsOpen = ref(false)
  const clipOptionsTarget = ref<string | null>(null)
  return {
    timelineZoom,
    timelinePoseExpanded,
    timelineEventsExpanded,
    animationImportPath,
    playingAnimationIds,
    pausedAnimationIds,
    animateTime,
    animateLength,
    animatePlaybackSpeed,
    selectedKeyframeTime,
    selectedKeyframeChannel,
    selectedKeyframeSide,
    selectedKeyframeFormat,
    selectedAnimationMarker,
    keyframeFormatWarning,
    keyframeFormatConfirmOpen,
    pendingKeyframeFormatConversion,
    eventDraftTrack,
    eventDraftTime,
    eventDraftValue,
    selectedAnimateEvent,
    clipOptionsOpen,
    clipOptionsTarget
  }
}
