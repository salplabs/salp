import type { Accessor, Signal } from '@solidjs/signals'
import {
  type EditableBone,
  animationChannelLanes,
  keyframeTimesFromClip,
  previewToModelPositionDelta,
  previewToModelRotationDelta,
  setPoseKeyframes,
  setPoseKeyframesWithResult,
  type AnimationDocument,
  type AnimationTransformChannel
} from '@salpland/editor-model'
import { jsonEquals } from '@salpland/json-source/jsonEquals'
import type { BoneRestPose } from '@salpland/model-viewer/editor'
import type { ModelAnimationPreviewViewer } from '../modelAnimationBindingTypes'
import type { ModelEditTool } from './useModelSelectionState'

type Context = {
  previewRef: Accessor<{
    getViewer?: () => ModelAnimationPreviewViewer | null
    isReady?: () => boolean
  } | null>

  isElementLocked: (bone: string, cube?: number | null, locator?: string | null) => boolean
  selectedKeyframeTime: Signal<number | null>
  selectedKeyframeChannel: Signal<'position' | 'rotation' | 'scale'>
  tool: Signal<ModelEditTool>
  animationDocument: Signal<AnimationDocument | null>
  selectedAnimation: Signal<string | null>
  posedBoneNames: Signal<string[]>
  selectedBoneName: Signal<string | null>
  animateStatus: Signal<string | null>
  applyAnimationDocument: (next: AnimationDocument) => void
  animateTime: Signal<number>
  selectedAnimationMarker: Signal<{
    channel: AnimationTransformChannel
    time: number
    bones: string[]
  } | null>
  animateLength: Signal<number>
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
    const selectedKeyframeChannelValue1 = bindings.selectedKeyframeChannel[0]()
    if (bindings.selectedKeyframeTime[0]() != null) return selectedKeyframeChannelValue1
    const toolValue2 = bindings.tool[0]()
    if (toolValue2 === 'move') return 'position'
    if (toolValue2 === 'rotate') return 'rotation'
    if (toolValue2 === 'scale') return 'scale'
    return selectedKeyframeChannelValue1
  }

  function addAnimateKeyframeAtTime(time: number) {
    const doc = bindings.animationDocument[0]()
    const id = bindings.selectedAnimation[0]()
    if (!doc || !id) return
    const clip = doc.animations[id]
    if (!clip) return
    const stamped = Math.max(0, Math.round(time * 100) / 100)
    const channel = activeAnimateChannel()
    // Prefer capture; otherwise fall through to timestamp insert (extends length).
    const selectedBoneNameValue4 = bindings.selectedBoneName[0]()
    const posedBoneNamesValue3 = bindings.posedBoneNames[0]()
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
      bindings.animateStatus[1](write.blockedReason ?? 'No editable animation channel changed.')
      return
    }
    if (write.blockedReason) bindings.animateStatus[1](write.blockedReason)
    const nextClip = write.clip
    bindings.applyAnimationDocument({
      ...doc,
      animations: { ...doc.animations, [id]: nextClip }
    })
    bindings.posedBoneNames[1]([])
    bindings.animateTime[1](stamped)
    bindings.selectedKeyframeTime[1](stamped)
    bindings.selectedKeyframeChannel[1](channel)
    const marker = animationChannelLanes(nextClip)
      .find(lane => lane.channel === channel)
      ?.markers.find(entry => Math.abs(entry.time - stamped) < 1e-6)
    bindings.selectedAnimationMarker[1](
      marker ? { channel, time: stamped, bones: [...marker.bones] } : null
    )
    if (
      nextClip.animation_length != null &&
      nextClip.animation_length > bindings.animateLength[0]()
    ) {
      bindings.animateLength[1](nextClip.animation_length)
    }
  }

  /**
   * Insert a timeline stamp at the playhead (or slightly after if one already exists).
   * Extends animation_length when needed so empty clips become editable.
   */
  function addAnimateTimestamp(rawTime?: number) {
    const doc = bindings.animationDocument[0]()
    const id = bindings.selectedAnimation[0]()
    if (!doc || !id) return
    const clip = doc.animations[id]
    if (!clip) return
    const channel = activeAnimateChannel()
    const existing = keyframeTimesFromClip(clip)
    let time = Math.round((rawTime ?? bindings.animateTime[0]()) * 100) / 100
    if (time < 0) time = 0
    if (existing.some(t => Math.abs(t - time) < 1e-4)) {
      time = Math.round((time + 0.05) * 100) / 100
    }
    if (existing.length === 0 && time <= 0) {
      time = 0
    }
    const animateLengthValue5 = bindings.animateLength[0]()
    const length = Math.max(
      clip.animation_length ?? 0,
      animateLengthValue5,
      time,
      ...(existing.length ? existing : [0]),
      existing.length === 0 ? 1 : 0
    )

    const bonesValue8 = bindings.bones()
    const selectedBoneNameValue7 = bindings.selectedBoneName[0]()
    const posedBoneNamesValue6 = bindings.posedBoneNames[0]()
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
      bindings.animateStatus[1]('No editable bones are available for this animation keyframe.')
      return
    }
    let nextClip: import('@salpland/editor-model').AnimationClip = {
      ...clip,
      animation_length: length
    }
    if (poses && Object.keys(poses).length > 0) {
      const write = setPoseKeyframesWithResult(nextClip, time, poses, {
        channels: [channel],
        materializeStart: true
      })
      nextClip = write.clip
      if (write.blockedReason) bindings.animateStatus[1](write.blockedReason)
      if (!write.changed && write.blockedReason) return
    } else if (boneFilter?.[0]) {
      // Rest-pose stamp so the marker is visible even without a live viewer pose.
      nextClip = setPoseKeyframes(
        nextClip,
        time,
        {
          [boneFilter[0]]: {
            position: [0, 0, 0],
            rotation: [0, 0, 0],
            scale: [1, 1, 1]
          }
        },
        {
          channels: [channel],
          materializeStart: true
        }
      )
    }
    if (jsonEquals(nextClip, clip)) {
      bindings.animateStatus[1]('No editable animation channel changed.')
      return
    }
    bindings.applyAnimationDocument({
      ...doc,
      animations: { ...doc.animations, [id]: nextClip }
    })
    bindings.posedBoneNames[1]([])
    bindings.animateLength[1](Math.max(animateLengthValue5, length))
    bindings.animateTime[1](time)
    bindings.selectedKeyframeTime[1](time)
    bindings.selectedKeyframeChannel[1](channel)
    const marker = animationChannelLanes(nextClip)
      .find(lane => lane.channel === channel)
      ?.markers.find(entry => Math.abs(entry.time - time) < 1e-6)
    bindings.selectedAnimationMarker[1](marker ? { channel, time, bones: [...marker.bones] } : null)
  }

  return {
    captureAnimationPoses,
    addAnimateKeyframeAtTime
  }
}
