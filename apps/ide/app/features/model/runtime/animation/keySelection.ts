import { createEffect, createMemo, createSignal, untrack } from '@solidjs/signals'
import {
  evaluateKeyframePreview,
  getBoneKeyframeChannelDetail,
  getBoneKeyframeDelta,
  getBoneKeyframeSideDetail,
  type AnimationChannelLane,
  type AnimationKeyframeFormat,
  type AnimationKeyframeSide,
  type AnimationTransformChannel
} from '@salplabs/editor-model'
import type { ModelAnimationBindingOptions } from '../../modelAnimationBindingTypes'
import type { ActiveClip } from './activeClip'
import type { AnimationClock } from './clock'

/** The bones that have a key of a channel at the same time. The timeline draws them as one. */
export type AnimationMarker = { channel: AnimationTransformChannel; time: number; bones: string[] }

/** The marker of a channel at a time, as its own copy. */
export function markerAt(
  lanes: readonly AnimationChannelLane[],
  channel: AnimationTransformChannel,
  time: number
): AnimationMarker | null {
  const marker = lanes
    .find(lane => lane.channel === channel)
    ?.markers.find(entry => Math.abs(entry.time - time) < 1e-6)
  return marker ? { channel, time, bones: [...marker.bones] } : null
}

/** Which key the timeline and the inspector are on, and what it holds. */
export function createKeySelection(
  { selectedBoneName, selectedAnimation }: ModelAnimationBindingOptions,
  { active, clock }: { active: ActiveClip; clock: AnimationClock }
) {
  const [time, writeTime] = createSignal<number | null>(null)
  const [channel, writeChannel] = createSignal<AnimationTransformChannel>('rotation')
  const [side, setSide] = createSignal<AnimationKeyframeSide>('post')
  const [format, setFormat] = createSignal<AnimationKeyframeFormat>('simple')
  const [formatWarning, setFormatWarning] = createSignal<string | null>(null)
  const [marker, setMarker] = createSignal<AnimationMarker | null>(null)
  /** Bones posed in the viewport since the last keyframe / seek reload. */
  const [posedBoneNames, setPosedBoneNames] = createSignal<string[]>([])

  // What the next edit changes. Signals show a new selection only after the flush.
  const target = {
    bone: untrack(selectedBoneName),
    time: null as number | null,
    channel: 'rotation' as AnimationTransformChannel
  }
  createEffect(selectedBoneName, bone => void (target.bone = bone))

  function setTime(next: number | null) {
    target.time = next
    writeTime(next)
  }
  function setChannel(next: AnimationTransformChannel) {
    target.channel = next
    writeChannel(next)
  }

  const channelDetails = createMemo(() => {
    const clip = active.clip()
    const bone = selectedBoneName()
    const at = time()
    return clip && bone && at != null ? getBoneKeyframeChannelDetail(clip, bone, at) : null
  })
  const channelDetail = createMemo(() => channelDetails()?.[channel()] ?? null)
  const sideDetail = createMemo(() => {
    const clip = active.clip()
    const bone = selectedBoneName()
    const at = time()
    return clip && bone && at != null
      ? getBoneKeyframeSideDetail(clip, bone, at, channel(), side())
      : null
  })
  const sidePreview = createMemo(() => {
    const raw = sideDetail()?.raw
    return raw == null ? null : evaluateKeyframePreview(raw, time() ?? clock.animateTime())
  })
  const delta = createMemo(() => {
    const clip = active.clip()
    const bone = selectedBoneName()
    const at = time()
    return clip && bone && at != null ? getBoneKeyframeDelta(clip, bone, at) : null
  })
  const pose = createMemo(() => {
    const bone = selectedBoneName()
    const at = time()
    return bone && at != null ? { bone, time: at, channel: channel() } : null
  })
  const boneRelativeTo = createMemo(() => {
    const value = active.clip()?.bones[selectedBoneName() ?? '']?.extras?.relative_to
    return value && typeof value === 'object' && !Array.isArray(value) ? JSON.stringify(value) : ''
  })

  createEffect(
    () => [active.clip(), time(), channel()],
    () =>
      untrack(() => {
        setFormat(channelDetail()?.format ?? 'simple')
        setFormatWarning(null)
      })
  )
  createEffect(
    selectedAnimation,
    (id, previous) => {
      if (id === previous) return
      setMarker(null)
      setFormat('simple')
      setFormatWarning(null)
    },
    { defer: true }
  )

  return {
    /** The bone, time and channel the next edit changes, also right after a command chose them. */
    target: (): Readonly<typeof target> => target,
    setTargetBone: (bone: string) => void (target.bone = bone),
    time,
    setTime,
    channel,
    setChannel,
    side,
    setSide,
    format,
    setFormat,
    formatWarning,
    setFormatWarning,
    marker,
    setMarker,
    posedBoneNames,
    setPosedBoneNames,
    channelDetails,
    channelDetail,
    sideDetail,
    sidePreview,
    delta,
    pose,
    boneRelativeTo
  }
}
export type KeySelection = ReturnType<typeof createKeySelection>
