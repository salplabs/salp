import type { Accessor, Signal } from '@solidjs/signals'
import { untrack } from '@solidjs/signals'
import { whenSettled as nextTick } from '~/runtime/settled'
import { createSignal as shallowRef, createEffect } from '@solidjs/signals'
import { createMemo as computed } from '@solidjs/signals'
import {
  type AnimationClip,
  type AnimationTransformChannel,
  editGraphKeyframe,
  graphKeyframes,
  setGraphBezierHandle,
  setGraphBezierLinked,
  setGraphInterpolation,
  type AnimationDocument,
  type GraphEditResult,
  type GraphKeyframeEdit
} from '@salpland/editor-model'
import type { ModelAnimationBinding } from './useModelAnimationBinding'
import type { useModelPreviewPanel } from './useModelPreviewPanel'

type Context = {
  selectedBoneName: Signal<string | null>
  activeAnimateClip: Accessor<AnimationClip | null>
  selectedKeyframeChannel: Signal<'position' | 'rotation' | 'scale'>
  selectedAnimation: Signal<string | null>
  previewRef: Signal<ReturnType<typeof useModelPreviewPanel>['exposed'] | null>
  timelineView: Signal<'dope' | 'graph'>
  sidePanel: Signal<'none' | 'texture' | 'animate'>
  resolvedAnimateDuration: Accessor<number>
  animationDocument: Signal<AnimationDocument | null>
  persistModelViewState: () => void
  isElementLocked: (bone: string, cube?: number | null, locator?: string | null) => boolean
  animateStatus: Signal<string | null>
  applyAnimationDocument: (next: AnimationDocument) => void
  emitState: () => void
  selectedAnimationMarker: Signal<{
    channel: AnimationTransformChannel
    time: number
    bones: string[]
  } | null>
  animation: ModelAnimationBinding
}
export function createModelGraphEdits(bindings: Context) {
  const graphSamples = shallowRef<{
    times: number[]
    values: Array<[number, number, number] | null>
  } | null>(null)
  const graphKeys = computed(() => {
    const bone = bindings.selectedBoneName[0]()
    return bone
      ? graphKeyframes(bindings.activeAnimateClip(), bone, bindings.selectedKeyframeChannel[0]())
      : []
  })
  const GRAPH_SAMPLES = 160

  function refreshGraphSamples() {
    const bone = bindings.selectedBoneName[0]()
    const id = bindings.selectedAnimation[0]()
    const viewer = bindings.previewRef[0]()?.getViewer()
    if (
      bindings.timelineView[0]() !== 'graph' ||
      bindings.sidePanel[0]() !== 'animate' ||
      !bone ||
      !id ||
      !viewer?.sampleAnimationChannel
    ) {
      graphSamples[1](null)
      return
    }
    const span = Math.max(bindings.resolvedAnimateDuration(), 0.05)
    const times = Array.from(
      { length: GRAPH_SAMPLES + 1 },
      (_, index) => (index / GRAPH_SAMPLES) * span
    )
    const values = viewer.sampleAnimationChannel(
      id,
      bone,
      bindings.selectedKeyframeChannel[0](),
      times
    )
    graphSamples[1](values ? { times, values } : null)
  }

  // The viewer receives document edits on the next tick; sample after it. A scenario
  // or the entity's scripts change what the clip's Molang reads.
  createEffect(
    () => [
      bindings.timelineView[0](),
      bindings.sidePanel[0](),
      bindings.selectedBoneName[0](),
      bindings.selectedKeyframeChannel[0](),
      bindings.selectedAnimation[0](),
      bindings.animationDocument[0](),
      bindings.resolvedAnimateDuration(),
      bindings.previewRef[0]()?.entity(),
      bindings.previewRef[0]()?.scenarioValues(),
      bindings.previewRef[0]()?.scenarioTracks(),
      bindings.previewRef[0]()?.scenarioVariables()
    ],
    () =>
      untrack(() => {
        void nextTick(() => requestAnimationFrame(refreshGraphSamples))
      }),
    { defer: false }
  )

  function setTimelineView(view: 'dope' | 'graph') {
    bindings.timelineView[1](view)
    bindings.persistModelViewState()
  }

  function applyGraphEdit(
    edit: (clip: import('@salpland/editor-model').AnimationClip, bone: string) => GraphEditResult,
    time: number
  ) {
    const doc = bindings.animationDocument[0]()
    const id = bindings.selectedAnimation[0]()
    const bone = bindings.selectedBoneName[0]()
    const clip = id ? doc?.animations[id] : undefined
    if (!doc || !id || !clip || !bone || bindings.isElementLocked(bone)) return
    const result = edit(clip, bone)
    bindings.animateStatus[1](result.error)
    if (result.clip === clip || result.error) return
    const hasCurves = Object.values(result.clip.bones).some(channel =>
      Object.values(channel.editorBezier ?? {}).some(keys => Object.keys(keys).length > 0)
    )
    bindings.applyAnimationDocument({
      ...doc,
      ...(hasCurves ? { editorDataPresent: true } : {}),
      animations: { ...doc.animations, [id]: result.clip }
    })
    selectGraphKey(time)
    bindings.emitState()
  }

  function selectGraphKey(time: number) {
    const bone = bindings.selectedBoneName[0]()
    if (!bone) return
    const selectedKeyframeChannelValue1 = bindings.selectedKeyframeChannel[0]()
    bindings.selectedAnimationMarker[1]({
      channel: selectedKeyframeChannelValue1,
      time,
      bones: [bone]
    })
    bindings.animation.timeline.onAnimateSelectPose({
      bone,
      time,
      channel: selectedKeyframeChannelValue1
    })
  }

  function commitGraphKey(edit: GraphKeyframeEdit) {
    applyGraphEdit(
      (clip, bone) => editGraphKeyframe(clip, bone, bindings.selectedKeyframeChannel[0](), edit),
      edit.to
    )
  }

  function commitGraphInterpolation(time: number, mode: 'linear' | 'catmullrom' | 'bezier') {
    applyGraphEdit(
      (clip, bone) =>
        setGraphInterpolation(clip, bone, bindings.selectedKeyframeChannel[0](), time, mode),
      time
    )
  }

  function commitGraphHandle(
    time: number,
    axis: 0 | 1 | 2,
    side: 'left' | 'right',
    offset: { time: number; value: number }
  ) {
    applyGraphEdit(
      (clip, bone) => ({
        clip: setGraphBezierHandle(
          clip,
          bone,
          bindings.selectedKeyframeChannel[0](),
          time,
          axis,
          side,
          offset
        ),
        error: null
      }),
      time
    )
  }

  function commitGraphLinked(time: number, linked: boolean) {
    applyGraphEdit(
      (clip, bone) => ({
        clip: setGraphBezierLinked(clip, bone, bindings.selectedKeyframeChannel[0](), time, linked),
        error: null
      }),
      time
    )
  }

  return {
    graphSamples,
    graphKeys,
    setTimelineView,
    selectGraphKey,
    commitGraphKey,
    commitGraphInterpolation,
    commitGraphHandle,
    commitGraphLinked
  }
}
