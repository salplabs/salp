import type { Accessor, Setter } from '@solidjs/signals'
import {
  type EditableBone,
  animationChannelLanes,
  keyframeTimesFromClip,
  previewToModelPositionDelta,
  previewToModelRotationDelta,
  setPoseKeyframesWithResult,
  type AnimationDocument,
  type AnimationTransformChannel
} from '@salplabs/editor-model'
import type { BoneRestPose } from '@salplabs/model-viewer/editor'
import type { ModelAnimationPreviewViewer } from '../modelAnimationBindingTypes'
import type { ModelEditTool } from './useModelSelectionState'

type Context = {
  previewRef: Accessor<{
    getViewer?: () => ModelAnimationPreviewViewer | null
    isReady?: () => boolean
  } | null>

  isElementLocked: (bone: string, cube?: number | null, locator?: string | null) => boolean
  selectedKeyframeTime: Accessor<number | null>
  setSelectedKeyframeTime: Setter<number | null>
  selectedKeyframeChannel: Accessor<'position' | 'rotation' | 'scale'>
  setSelectedKeyframeChannel: Setter<'position' | 'rotation' | 'scale'>
  tool: Accessor<ModelEditTool>
  animationDocument: Accessor<AnimationDocument | null>
  selectedAnimation: Accessor<string | null>
  posedBoneNames: Accessor<string[]>
  setPosedBoneNames: Setter<string[]>
  selectedBoneName: Accessor<string | null>
  setAnimateStatus: Setter<string | null>
  applyAnimationDocument: (next: AnimationDocument) => void
  animateTime: Accessor<number>
  setAnimateTime: Setter<number>
  setSelectedAnimationMarker: Setter<{
    channel: AnimationTransformChannel
    time: number
    bones: string[]
  } | null>
  animateLength: Accessor<number>
  setAnimateLength: Setter<number>
  bones: Accessor<EditableBone[]>
}
export function createAnimationPoseCommands(bindings: Context) {
  function captureAnimationPoses(onlyBones?: string[] | null) {
    const viewer = bindings.previewRef()?.getViewer?.() as {
      getModel?: () => {
        getBoneMap: () => Map<
          string,
          {
            rotation: { x: number; y: number; z: number }
            position: { x: number; y: number; z: number }
            scale: { x: number; y: number; z: number }
            userData: Record<string, unknown>
          }
        >
      }
    } | null
    const model = viewer?.getModel?.()
    if (!model) return null
    const filter = onlyBones != null ? new Set(onlyBones) : null
    const poses: Record<
      string,
      {
        position: [number, number, number]
        rotation: [number, number, number]
        scale: [number, number, number]
      }
    > = {}
    for (const [name, bone] of model.getBoneMap()) {
      if (filter && !filter.has(name)) continue
      if (bindings.isElementLocked(name)) continue
      // Clips compose on the entity's rest pose (bind pose under the rest
      // layer), so a captured key holds only what the clip adds.
      const rest = bone.userData.restPose as BoneRestPose | undefined
      const restRotation = rest?.rotation ??
        (bone.userData.defaultRotation as [number, number, number] | undefined) ?? [0, 0, 0]
      const restPosition = rest?.position ??
        (bone.userData.defaultPosition as [number, number, number] | undefined) ?? [0, 0, 0]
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

  function activeAnimateChannel(): AnimationTransformChannel {
    const selectedKeyframeChannelValue1 = bindings.selectedKeyframeChannel()
    if (bindings.selectedKeyframeTime() != null) return selectedKeyframeChannelValue1
    const toolValue2 = bindings.tool()
    if (toolValue2 === 'move') return 'position'
    if (toolValue2 === 'rotate') return 'rotation'
    if (toolValue2 === 'scale') return 'scale'
    return selectedKeyframeChannelValue1
  }

  function addAnimateKeyframeAtTime(time: number) {
    const doc = bindings.animationDocument()
    const id = bindings.selectedAnimation()
    if (!doc || !id) return
    const clip = doc.animations[id]
    if (!clip) return
    const stamped = Math.max(0, Math.round(time * 100) / 100)
    const channel = activeAnimateChannel()
    // Prefer capture; otherwise fall through to timestamp insert (extends length).
    const selectedBoneNameValue4 = bindings.selectedBoneName()
    const posedBoneNamesValue3 = bindings.posedBoneNames()
    const boneFilter =
      (posedBoneNamesValue3.length > 0
        ? posedBoneNamesValue3
        : selectedBoneNameValue4
          ? [selectedBoneNameValue4]
          : null
      )?.filter(bone => !bindings.isElementLocked(bone)) ?? null
    const poses = captureAnimationPoses(boneFilter)
    if (!poses || Object.keys(poses).length === 0) {
      addAnimateTimestamp(stamped)
      return
    }
    const write = setPoseKeyframesWithResult(clip, stamped, poses, {
      channels: [channel],
      materializeStart: true
    })
    if (!write.changed) {
      bindings.setAnimateStatus(write.blockedReason ?? 'No editable animation channel changed.')
      return
    }
    if (write.blockedReason) bindings.setAnimateStatus(write.blockedReason)
    const nextClip = write.clip
    bindings.applyAnimationDocument({
      ...doc,
      animations: { ...doc.animations, [id]: nextClip }
    })
    bindings.setPosedBoneNames([])
    bindings.setAnimateTime(stamped)
    bindings.setSelectedKeyframeTime(stamped)
    bindings.setSelectedKeyframeChannel(channel)
    const marker = animationChannelLanes(nextClip)
      .find(lane => lane.channel === channel)
      ?.markers.find(entry => Math.abs(entry.time - stamped) < 1e-6)
    bindings.setSelectedAnimationMarker(
      marker ? { channel, time: stamped, bones: [...marker.bones] } : null
    )
    if (nextClip.animation_length != null && nextClip.animation_length > bindings.animateLength()) {
      bindings.setAnimateLength(nextClip.animation_length)
    }
  }

  /**
   * Insert a timeline stamp at the playhead (or slightly after if one already exists).
   * Extends animation_length when needed so empty clips become editable.
   */
  function addAnimateTimestamp(rawTime?: number) {
    const doc = bindings.animationDocument()
    const id = bindings.selectedAnimation()
    if (!doc || !id) return
    const clip = doc.animations[id]
    if (!clip) return
    const channel = activeAnimateChannel()
    const existing = keyframeTimesFromClip(clip)
    let time = Math.round((rawTime ?? bindings.animateTime()) * 100) / 100
    if (time < 0) time = 0
    if (existing.some(t => Math.abs(t - time) < 1e-4)) {
      time = Math.round((time + 0.05) * 100) / 100
    }
    if (existing.length === 0 && time <= 0) {
      time = 0
    }
    const animateLengthValue5 = bindings.animateLength()
    const length = Math.max(
      clip.animation_length ?? 0,
      animateLengthValue5,
      time,
      ...(existing.length ? existing : [0]),
      existing.length === 0 ? 1 : 0
    )

    const bonesValue8 = bindings.bones()
    const selectedBoneNameValue7 = bindings.selectedBoneName()
    const posedBoneNamesValue6 = bindings.posedBoneNames()
    const boneFilter =
      (posedBoneNamesValue6.length > 0
        ? posedBoneNamesValue6
        : selectedBoneNameValue7
          ? [selectedBoneNameValue7]
          : bonesValue8[0]
            ? [bonesValue8[0].name]
            : null
      )?.filter(bone => !bindings.isElementLocked(bone)) ?? null
    const poses = captureAnimationPoses(boneFilter)
    if (
      boneFilter?.length === 0 ||
      (poses && Object.keys(poses).length === 0 && boneFilter === null)
    ) {
      bindings.setAnimateStatus('No editable bones are available for this animation keyframe.')
      return
    }
    const rest = boneFilter?.[0]
    const write = setPoseKeyframesWithResult(
      { ...clip, animation_length: length },
      time,
      poses && Object.keys(poses).length
        ? poses
        : rest
          ? { [rest]: { position: [0, 0, 0], rotation: [0, 0, 0], scale: [1, 1, 1] } }
          : {},
      { channels: [channel], materializeStart: true }
    )
    if (write.blockedReason) bindings.setAnimateStatus(write.blockedReason)
    if (!write.changed && (write.blockedReason || length === clip.animation_length)) {
      if (!write.blockedReason) bindings.setAnimateStatus('No editable animation channel changed.')
      return
    }
    const nextClip = write.clip
    bindings.applyAnimationDocument({
      ...doc,
      animations: { ...doc.animations, [id]: nextClip }
    })
    bindings.setPosedBoneNames([])
    bindings.setAnimateLength(Math.max(animateLengthValue5, length))
    bindings.setAnimateTime(time)
    bindings.setSelectedKeyframeTime(time)
    bindings.setSelectedKeyframeChannel(channel)
    const marker = animationChannelLanes(nextClip)
      .find(lane => lane.channel === channel)
      ?.markers.find(entry => Math.abs(entry.time - time) < 1e-6)
    bindings.setSelectedAnimationMarker(marker ? { channel, time, bones: [...marker.bones] } : null)
  }

  return {
    captureAnimationPoses,
    addAnimateKeyframeAtTime
  }
}
