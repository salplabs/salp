import {
  animationChannelLanes,
  canMaterializeBoneKeyframeChannel,
  moveKeyframe,
  removeAnimationBoneData,
  removeAnimationChannelClusterAt,
  roundedAnimationTime,
  setBoneKeyframeChannelValue,
  type AnimationClip,
  type AnimationKeyframeSide,
  type AnimationTransformChannel,
  type Vec3
} from '@salplabs/editor-model'
import { adjacentStudioTime } from '~/utils/studioInteractions'
import type { ModelAnimationBindingOptions } from '../../modelAnimationBindingTypes'
import type { ActiveClip } from './activeClip'
import type { EditedAnimation } from './animationDocument'
import type { AnimationClock } from './clock'
import type { AnimationEvents } from './events'
import { markerAt, type AnimationMarker, type KeySelection } from './keySelection'
import type { OnionSkin } from './onionSkin'
import type { AnimationPoses } from './poses'
import type { Seeking } from './seeking'

const CHANNELS = ['position', 'rotation', 'scale'] as const

/** Selects, moves and removes keys on the timeline. */
export function createKeyCommands(
  options: ModelAnimationBindingOptions,
  {
    active,
    clock,
    keys,
    onion,
    seeking,
    animation,
    events,
    poses
  }: {
    active: ActiveClip
    clock: AnimationClock
    keys: KeySelection
    onion: OnionSkin
    seeking: Seeking
    animation: EditedAnimation
    events: AnimationEvents
    poses: AnimationPoses
  }
) {
  const { isElementLocked, setAnimateStatus, emitState } = options

  function selectKeyBone(name: string) {
    keys.setTargetBone(name)
    const bone = options.bones().find(entry => entry.name === name)
    if (bone) {
      options.selectBone(bone)
      return
    }
    // Keep orphaned animation channels inspectable after a geometry bone is
    // deleted; the channel remains editable as raw animation data.
    options.setSelectedBoneName(name)
    options.setSelectedBoneGroup([name])
    options.setSelectedCubeIndex(null)
    options.setSelectedLocatorName(null)
    emitState()
  }

  function focusKey(time: number) {
    events.clear()
    keys.setTime(time)
    seeking.seek(time, { emit: true })
  }

  /** Selects the keys at a time. Selecting the same time again clears the selection. */
  function selectKey(time: number | null) {
    const before = keys.time()
    keys.setMarker(null)
    if (time != null && (before == null || Math.abs(before - time) >= 1e-6)) {
      focusKey(time)
      return
    }
    events.clear()
    keys.setTime(null)
    onion.refresh()
    emitState()
  }

  function selectPose({
    bone,
    time,
    channel
  }: {
    bone: string
    time: number
    channel?: AnimationTransformChannel
  }) {
    events.clear()
    keys.setTime(time)
    if (channel) {
      keys.setChannel(channel)
      if (!keys.marker())
        keys.setMarker(
          markerAt(active.channelLanes(), channel, time) ?? { channel, time, bones: [bone] }
        )
    }
    selectKeyBone(bone)
    seeking.seek(time, { emit: true })
  }

  function selectMarker(marker: AnimationMarker | null) {
    keys.setMarker(marker ? { ...marker, bones: [...marker.bones] } : null)
    if (!marker) return
    events.clear()
    keys.setTime(marker.time)
  }

  /** The clip with a key that holds the bone as the viewport shows it. */
  function withKey(
    clip: AnimationClip,
    bone: string,
    time: number,
    channel: AnimationTransformChannel
  ) {
    const captured = poses.capture([bone])?.[bone]?.[channel]
    const value: Vec3 = captured ? [...captured] : channel === 'scale' ? [1, 1, 1] : [0, 0, 0]
    return setBoneKeyframeChannelValue(clip, bone, time, channel, value, { materializeStart: true })
  }

  function addBone(bone: string) {
    const selected = animation.selected()
    const time = keys.time()
    const channel = keys.channel()
    if (!options.animationDocument() || !options.selectedAnimation() || time == null) return
    if (!options.bones().some(entry => entry.name === bone)) return
    if (isElementLocked(bone)) {
      setAnimateStatus(`${bone} is locked and cannot be added to the animation key.`)
      return
    }
    if (
      !selected ||
      !canMaterializeBoneKeyframeChannel(selected.clip, bone, time, channel, false)
    ) {
      setAnimateStatus(
        `${bone} already has unsupported or authored ${channel} data at this timestamp.`
      )
      return
    }
    const next = withKey(selected.clip, bone, time, channel)
    if (next === selected.clip) return
    animation.replaceClip(selected.id, next)
    keys.setMarker(
      markerAt(animationChannelLanes(next), channel, time) ?? { channel, time, bones: [bone] }
    )
    selectKeyBone(bone)
    seeking.seek(time, { emit: true })
  }

  /** Removes everything the clip has for a bone, and selects another key at the same time. */
  function removeBone(bone: string) {
    const selected = animation.selected()
    const time = keys.time()
    if (!selected || time == null) return
    if (isElementLocked(bone)) {
      setAnimateStatus(`${bone} is locked and cannot be removed from the animation.`)
      return
    }
    const next = removeAnimationBoneData(selected.clip, bone)
    if (next === selected.clip) {
      setAnimateStatus(`${bone} has unsupported animation data and was left unchanged.`)
      return
    }
    animation.replaceClip(selected.id, next)
    const lanes = animationChannelLanes(next)
    const replacement = [keys.channel(), ...CHANNELS]
      .map(channel => markerAt(lanes, channel, time))
      .find(marker => marker?.bones.length)
    keys.setMarker(replacement ?? null)
    if (!replacement) {
      keys.setTime(null)
      emitState()
      return
    }
    keys.setChannel(replacement.channel)
    keys.setTime(time)
    selectKeyBone(replacement.bones[0]!)
    seeking.seek(time, { emit: true })
  }

  /** Shows a channel of the selected key, and adds a key to it if it has none. */
  function selectChannel(channel: AnimationTransformChannel) {
    const selected = animation.selected()
    const bone = options.selectedBoneName()
    const time = keys.time()
    keys.setChannel(channel)
    if (!bone || time == null) {
      emitState()
      return
    }
    let clip = selected?.clip ?? null
    if (
      selected &&
      canMaterializeBoneKeyframeChannel(selected.clip, bone, time, channel, isElementLocked(bone))
    ) {
      const next = withKey(selected.clip, bone, time, channel)
      if (next !== selected.clip) {
        clip = next
        animation.replaceClip(selected.id, next)
        clock.setAnimateLength(Math.max(clock.animateLength(), next.animation_length ?? 0))
        seeking.seek(time)
      }
    }
    keys.setMarker(
      markerAt(animationChannelLanes(clip), channel, time) ?? { channel, time, bones: [bone] }
    )
    emitState()
  }

  function moveKeys({ from, to, bones }: { from: number; to: number; bones?: string[] }) {
    const selected = animation.selected()
    if (!selected) return
    const lockedBones = Object.keys(selected.clip.bones).filter(bone => isElementLocked(bone))
    const next = moveKeyframe(
      selected.clip,
      from,
      to,
      bones ?? null,
      lockedBones.length ? { excludeBones: lockedBones } : undefined
    )
    if (next === selected.clip) {
      setAnimateStatus(
        `Cannot move the key at ${to.toFixed(2)}s: the destination already has authored data.`
      )
      return
    }
    animation.replaceClip(selected.id, next)
    const time = roundedAnimationTime(to)
    keys.setTime(time)
    clock.setAnimateTime(time)
    const marker = keys.marker()
    if (marker && Math.abs(marker.time - from) < 1e-6) keys.setMarker({ ...marker, time })
    emitState()
  }

  function removeMarker({ channel, time, bones }: AnimationMarker) {
    const selected = animation.selected()
    if (!selected) return
    const lockedBones = bones.filter(bone => isElementLocked(bone))
    if (lockedBones.length === bones.length) {
      setAnimateStatus('The selected transform marker is locked.')
      return
    }
    const next = removeAnimationChannelClusterAt(selected.clip, channel, time, bones, {
      excludeBones: lockedBones
    })
    if (next === selected.clip) {
      setAnimateStatus('The selected transform marker contains no editable channel values.')
      return
    }
    animation.replaceClip(selected.id, next)
    keys.setMarker(null)
    keys.setTime(null)
    emitState()
  }

  return {
    selectKey,
    focusKey,
    selectPose,
    selectMarker,
    selectChannel,
    addBone,
    removeBone,
    moveKeys,
    removeMarker,
    selectSide(side: AnimationKeyframeSide) {
      keys.setSide(side)
      emitState()
    },
    clearKey: () => selectKey(null),
    selectNeighbor(direction: 'previous' | 'next') {
      const focus = keys.time() ?? clock.animateTime()
      const time = adjacentStudioTime(active.keyframeTimes(), focus, direction)
      if (time !== null) selectKey(time)
    }
  }
}
export type KeyCommands = ReturnType<typeof createKeyCommands>
