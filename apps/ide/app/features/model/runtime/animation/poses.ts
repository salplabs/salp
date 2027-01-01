import type { Seeking } from './seeking'
import type { AnimationTransport } from './useAnimationTransport'
import {
  animationChannelLanes,
  keyframeTimesFromClip,
  roundedAnimationTime,
  previewToModelPositionDelta,
  previewToModelRotationDelta,
  setPoseKeyframesWithResult,
  setBoneKeyframeTransformChannel,
  type AnimationTransformChannel,
  type Vec3
} from '@salplabs/editor-model'
import type { BoneRestPose } from '@salplabs/model-viewer/editor'
import type { ModelAnimationBindingOptions } from '../../modelAnimationBindingTypes'
import type { EditedAnimation } from './animationDocument'
import type { AnimationClock } from './clock'
import { markerAt, type KeySelection } from './keySelection'
import type { TimelineViewer } from './viewer'

type Vector = { x: number; y: number; z: number }
type PosedModel = {
  getBoneMap(): Map<
    string,
    { rotation: Vector; position: Vector; scale: Vector; userData: Record<string, unknown> }
  >
}
type BonePoses = Record<string, Record<AnimationTransformChannel, Vec3>>

const TOOL_CHANNELS: Record<string, AnimationTransformChannel | undefined> = {
  move: 'position',
  rotate: 'rotation',
  scale: 'scale'
}

/** Reads the pose of the bones in the viewport, and writes it as keys. */
export function createAnimationPoses(
  {
    isElementLocked,
    selectedBoneName,
    selectPosedBone,
    bones,
    tool,
    setAnimateStatus
  }: Pick<
    ModelAnimationBindingOptions,
    | 'isElementLocked'
    | 'selectedBoneName'
    | 'selectPosedBone'
    | 'bones'
    | 'tool'
    | 'setAnimateStatus'
  >,
  {
    viewer,
    clock,
    keys,
    animation,
    transport,
    seeking
  }: {
    viewer: TimelineViewer
    clock: AnimationClock
    keys: KeySelection
    animation: EditedAnimation
    transport: AnimationTransport
    seeking: Seeking
  }
) {
  /** What the bones that aren't locked add to their pose at rest. Null without a model. */
  function capture(onlyBones?: readonly string[] | null): BonePoses | null {
    const current = viewer.current() as { getModel?(): PosedModel } | null
    const model = current?.getModel?.()
    if (!model) return null
    const filter = onlyBones != null ? new Set(onlyBones) : null
    const poses: BonePoses = {}
    for (const [name, bone] of model.getBoneMap()) {
      if (filter && !filter.has(name)) continue
      if (isElementLocked(name)) continue
      // Clips compose on the entity's rest pose (bind pose under the rest
      // layer), so a captured key holds only what the clip adds.
      const rest = bone.userData.restPose as BoneRestPose | undefined
      const restRotation = rest?.rotation ??
        (bone.userData.defaultRotation as Vec3 | undefined) ?? [0, 0, 0]
      const restPosition = rest?.position ??
        (bone.userData.defaultPosition as Vec3 | undefined) ?? [0, 0, 0]
      const restScale = rest?.scale ?? [1, 1, 1]
      // The model preview and authored animation share raw Bedrock axes.
      poses[name] = {
        position: previewToModelPositionDelta([
          bone.position.x - restPosition[0],
          bone.position.y - restPosition[1],
          bone.position.z - restPosition[2]
        ]),
        rotation: previewToModelRotationDelta([
          ((bone.rotation.x - restRotation[0]) * 180) / Math.PI,
          ((bone.rotation.y - restRotation[1]) * 180) / Math.PI,
          ((bone.rotation.z - restRotation[2]) * 180) / Math.PI
        ]),
        scale: [
          bone.scale.x - restScale[0] + 1,
          bone.scale.y - restScale[1] + 1,
          bone.scale.z - restScale[2] + 1
        ]
      }
    }
    return poses
  }

  /** The selected key decides which channel a new one gets, and the tool without one. */
  const activeChannel = () =>
    (keys.time() == null ? TOOL_CHANNELS[tool()] : undefined) ?? keys.channel()

  function posedBones() {
    const posed = keys.posedBoneNames()
    const selected = selectedBoneName()
    return posed.length ? posed : selected ? [selected] : null
  }

  function showKey(clip: Parameters<typeof animationChannelLanes>[0], time: number) {
    const channel = activeChannel()
    keys.setPosedBoneNames([])
    clock.setAnimateTime(time)
    keys.setTime(time)
    keys.setChannel(channel)
    keys.setMarker(markerAt(animationChannelLanes(clip), channel, time))
  }

  /** Writes a key with the pose of the posed or selected bones. */
  function addKeyAt(rawTime: number) {
    const selected = animation.selected()
    if (!selected) return
    const time = Math.max(0, Math.round(rawTime * 100) / 100)
    const poses = capture(posedBones()?.filter(bone => !isElementLocked(bone)))
    if (!poses || !Object.keys(poses).length) {
      addEmptyKeyAt(time)
      return
    }
    const write = setPoseKeyframesWithResult(selected.clip, time, poses, {
      channels: [activeChannel()],
      materializeStart: true
    })
    if (!write.changed) {
      setAnimateStatus(write.blockedReason ?? 'No editable animation channel changed.')
      return
    }
    if (write.blockedReason) setAnimateStatus(write.blockedReason)
    animation.replaceClip(selected.id, write.clip)
    showKey(write.clip, time)
    const length = write.clip.animation_length
    if (length != null && length > clock.animateLength()) clock.setAnimateLength(length)
  }

  /**
   * Insert a timeline stamp at the playhead (or slightly after if one already exists).
   * Extends animation_length when needed so empty clips become editable.
   */
  function addEmptyKeyAt(rawTime: number) {
    const selected = animation.selected()
    if (!selected) return
    const { id, clip } = selected
    const existing = keyframeTimesFromClip(clip)
    const isTaken = existing.some(other => Math.abs(other - rawTime) < 1e-4)
    const time = isTaken ? Math.round((rawTime + 0.05) * 100) / 100 : rawTime
    const length = Math.max(
      clip.animation_length ?? 0,
      clock.animateLength(),
      time,
      ...(existing.length ? existing : [1])
    )
    const first = bones()[0]
    const names =
      (posedBones() ?? (first ? [first.name] : null))?.filter(bone => !isElementLocked(bone)) ??
      null
    const captured = capture(names)
    const poses = captured && Object.keys(captured).length ? captured : null
    if (names?.length === 0 || (captured && !poses && names === null)) {
      setAnimateStatus('No editable bones are available for this animation keyframe.')
      return
    }
    const bone = names?.[0]
    const write = setPoseKeyframesWithResult(
      { ...clip, animation_length: length },
      time,
      poses ??
        (bone ? { [bone]: { position: [0, 0, 0], rotation: [0, 0, 0], scale: [1, 1, 1] } } : {}),
      { channels: [activeChannel()], materializeStart: true }
    )
    if (write.blockedReason) setAnimateStatus(write.blockedReason)
    if (!write.changed && (write.blockedReason || length === clip.animation_length)) {
      if (!write.blockedReason) setAnimateStatus('No editable animation channel changed.')
      return
    }
    animation.replaceClip(id, write.clip)
    showKey(write.clip, time)
    clock.setAnimateLength(length)
  }

  /** The gizmo has already moved the scene. Write the pose relative to the bone at rest. */
  function applyViewportPose(bone: string, mode: 'move' | 'rotate' | 'scale') {
    transport.stopForPose()
    const posed = keys.posedBoneNames()
    if (!posed.includes(bone)) keys.setPosedBoneNames([...posed, bone])
    selectPosedBone(bone)

    const time = keys.time() ?? roundedAnimationTime(clock.animateTime())
    const selected = animation.selected()
    if (!selected) return
    const pose = capture([bone])?.[bone]
    if (!pose) return
    const channel = TOOL_CHANNELS[mode]!
    const result = setBoneKeyframeTransformChannel(
      selected.clip,
      bone,
      time,
      channel,
      pose[channel],
      {
        materializeStart: true,
        locked: isElementLocked(bone)
      }
    )
    if (result.blockedReason) {
      setAnimateStatus(result.blockedReason)
      return
    }
    if (!result.changed) return
    clock.setAnimateTime(time)
    keys.setTime(time)
    keys.setChannel(channel)
    keys.setMarker(
      markerAt(animationChannelLanes(result.clip), channel, time) ?? {
        channel,
        time,
        bones: [bone]
      }
    )
    animation.replaceClip(selected.id, result.clip)
    seeking.seek(time)
  }

  return { capture, addKeyAt, applyViewportPose }
}
export type AnimationPoses = ReturnType<typeof createAnimationPoses>
