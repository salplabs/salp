import type { Accessor, Setter } from '@solidjs/signals'
import { whenSettled } from '~/runtime/settled'
import { createEffect, createMemo, createSignal, untrack } from '@solidjs/signals'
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
} from '@salplabs/editor-model'
import type { ModelAnimationBinding } from './useModelAnimationBinding'
import type { useModelPreviewPanel } from './useModelPreviewPanel'

type Context = {
  selectedBoneName: Accessor<string | null>
  activeAnimateClip: Accessor<AnimationClip | null>
  selectedKeyframeChannel: Accessor<'position' | 'rotation' | 'scale'>
  selectedAnimation: Accessor<string | null>
  previewRef: Accessor<ReturnType<typeof useModelPreviewPanel>['exposed'] | null>
  timelineView: Accessor<'dope' | 'graph'>
  writeTimelineView: Setter<'dope' | 'graph'>
  sidePanel: Accessor<'none' | 'texture' | 'animate'>
  resolvedAnimateDuration: Accessor<number>
  animationDocument: Accessor<AnimationDocument | null>
  persistModelViewState: () => void
  isElementLocked: (bone: string, cube?: number | null, locator?: string | null) => boolean
  setAnimateStatus: Setter<string | null>
  applyAnimationDocument: (next: AnimationDocument) => void
  emitState: () => void
  setSelectedAnimationMarker: Setter<{
    channel: AnimationTransformChannel
    time: number
    bones: string[]
  } | null>
  animation: ModelAnimationBinding
}
export function createModelGraphEdits(bindings: Context) {
  const [graphSamples, setGraphSamples] = createSignal<{
    times: number[]
    values: Array<[number, number, number] | null>
  } | null>(null)
  const graphKeys = createMemo(() => {
    const bone = bindings.selectedBoneName()
    return bone
      ? graphKeyframes(bindings.activeAnimateClip(), bone, bindings.selectedKeyframeChannel())
      : []
  })
  const GRAPH_SAMPLES = 160

  function refreshGraphSamples() {
    const bone = bindings.selectedBoneName()
    const id = bindings.selectedAnimation()
    const viewer = bindings.previewRef()?.getViewer()
    if (
      bindings.timelineView() !== 'graph' ||
      bindings.sidePanel() !== 'animate' ||
      !bone ||
      !id ||
      !viewer?.sampleAnimationChannel
    ) {
      setGraphSamples(null)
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
      bindings.selectedKeyframeChannel(),
      times
    )
    setGraphSamples(values ? { times, values } : null)
  }

  // The viewer receives document edits on the next tick; sample after it. A scenario
  // or the entity's scripts change what the clip's Molang reads.
  createEffect(
    () => [
      bindings.timelineView(),
      bindings.sidePanel(),
      bindings.selectedBoneName(),
      bindings.selectedKeyframeChannel(),
      bindings.selectedAnimation(),
      bindings.animationDocument(),
      bindings.resolvedAnimateDuration(),
      bindings.previewRef()?.entity(),
      bindings.previewRef()?.scenarioValues(),
      bindings.previewRef()?.scenarioTracks(),
      bindings.previewRef()?.scenarioVariables()
    ],
    () =>
      untrack(() => {
        void whenSettled(() => requestAnimationFrame(refreshGraphSamples))
      }),
    { defer: false }
  )

  function setTimelineView(view: 'dope' | 'graph') {
    bindings.writeTimelineView(view)
    bindings.persistModelViewState()
  }

  function applyGraphEdit(
    edit: (clip: import('@salplabs/editor-model').AnimationClip, bone: string) => GraphEditResult,
    time: number
  ) {
    const doc = bindings.animationDocument()
    const id = bindings.selectedAnimation()
    const bone = bindings.selectedBoneName()
    const clip = id ? doc?.animations[id] : undefined
    if (!doc || !id || !clip || !bone || bindings.isElementLocked(bone)) return
    const result = edit(clip, bone)
    bindings.setAnimateStatus(result.error)
    if (result.clip === clip || result.error) return
    const hasCurves = Object.values(result.clip.bones[bone]?.editorBezier ?? {}).some(
      keys => Object.keys(keys).length > 0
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
    const bone = bindings.selectedBoneName()
    if (!bone) return
    const selectedKeyframeChannelValue1 = bindings.selectedKeyframeChannel()
    bindings.setSelectedAnimationMarker({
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
      (clip, bone) => editGraphKeyframe(clip, bone, bindings.selectedKeyframeChannel(), edit),
      edit.to
    )
  }

  function commitGraphInterpolation(time: number, mode: 'linear' | 'catmullrom' | 'bezier') {
    applyGraphEdit(
      (clip, bone) =>
        setGraphInterpolation(clip, bone, bindings.selectedKeyframeChannel(), time, mode),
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
          bindings.selectedKeyframeChannel(),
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
        clip: setGraphBezierLinked(clip, bone, bindings.selectedKeyframeChannel(), time, linked),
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
