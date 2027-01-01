import { createEffect, createMemo, createSignal, untrack } from '@solidjs/signals'
import {
  editGraphKeyframe,
  graphKeyframes,
  setGraphBezierHandle,
  setGraphBezierLinked,
  setGraphInterpolation,
  type AnimationClip,
  type AnimationTransformChannel,
  type GraphEditResult,
  type GraphKeyframeEdit
} from '@salplabs/editor-model'
import { whenSettled } from '~/shared/settled'
import type { ModelAnimationBinding } from '../animation/useModelAnimationBinding'
import type { IsElementLocked } from './locks'
import type { OpenAnimation } from './openAnimation'
import type { ModelEditState } from './state'

const SAMPLES = 160

/** The curves of the selected bone and channel: what the viewer plays, and edits of their keys. */
export function createAnimationGraph({
  state: {
    selection,
    sidePanel,
    previewRef,
    timelineView,
    writeTimelineView,
    persistModelViewState
  },
  openAnimation: { animationDocument, selectedAnimation, animateStatus, setAnimateStatus },
  animation,
  isElementLocked,
  emitState
}: {
  state: ModelEditState
  openAnimation: OpenAnimation
  animation: ModelAnimationBinding
  isElementLocked: IsElementLocked
  emitState: () => void
}) {
  const { clock, keys: selectedKey, timeline } = animation
  const { selectedBoneName } = selection
  const { channel } = selectedKey

  const [samples, setSamples] = createSignal<{
    times: number[]
    values: Array<[number, number, number] | null>
  } | null>(null)
  const keys = createMemo(() => {
    const bone = selectedBoneName()
    return bone ? graphKeyframes(animation.activeClip(), bone, channel()) : []
  })

  function readSamples() {
    const bone = selectedBoneName()
    const id = selectedAnimation()
    const viewer = previewRef()?.getViewer()
    const isOpen = timelineView() === 'graph' && sidePanel() === 'animate'
    if (!isOpen || !bone || !id || !viewer?.sampleAnimationChannel) {
      setSamples(null)
      return
    }
    const span = Math.max(clock.duration(), 0.05)
    const times = Array.from({ length: SAMPLES + 1 }, (_, index) => (index / SAMPLES) * span)
    const values = viewer.sampleAnimationChannel(id, bone, channel(), times)
    setSamples(values ? { times, values } : null)
  }
  // The viewer receives document edits on the next tick; sample after it. A scenario
  // or the entity's scripts change what the clip's Molang reads.
  createEffect(
    () => [
      timelineView(),
      sidePanel(),
      selectedBoneName(),
      channel(),
      selectedAnimation(),
      animationDocument(),
      clock.duration(),
      previewRef()?.entity(),
      previewRef()?.scenarioValues(),
      previewRef()?.scenarioTracks(),
      previewRef()?.scenarioVariables()
    ],
    () => void untrack(() => whenSettled(() => requestAnimationFrame(readSamples)))
  )

  function selectKey(time: number) {
    const bone = selectedBoneName()
    if (!bone) return
    selectedKey.setMarker({ channel: channel(), time, bones: [bone] })
    timeline.onAnimateSelectPose({ bone, time, channel: channel() })
  }

  function edit(change: (clip: AnimationClip, bone: string) => GraphEditResult, time: number) {
    const document = animationDocument()
    const selected = animation.selectedClip()
    const bone = selectedBoneName()
    if (!document || !selected || !bone || isElementLocked(bone)) return
    const { clip, error } = change(selected.clip, bone)
    setAnimateStatus(error)
    if (clip === selected.clip || error) return
    const hasCurves = Object.values(clip.bones[bone]?.editorBezier ?? {}).some(
      times => Object.keys(times).length > 0
    )
    animation.applyDocument({
      ...document,
      ...(hasCurves ? { editorDataPresent: true } : {}),
      animations: { ...document.animations, [selected.id]: clip }
    })
    selectKey(time)
    emitState()
  }

  return {
    setTimelineView(view: 'dope' | 'graph') {
      writeTimelineView(view)
      persistModelViewState()
    },
    /** What the graph shows and does. */
    view: {
      get duration() {
        return clock.duration()
      },
      get currentTime() {
        return timeline.currentTime
      },
      get bone() {
        return selectedBoneName()
      },
      get clipId() {
        return selectedAnimation()
      },
      get status() {
        return animateStatus()
      },
      get channel() {
        return channel()
      },
      get keys() {
        return keys()
      },
      get samples() {
        return samples()
      },
      get selectedTime() {
        return selectedKey.time()
      },
      get locked() {
        return selection.currentElementLocked()
      },
      seek: timeline.onAnimateSeek,
      selectKey,
      setChannel: (next: AnimationTransformChannel) => selectedKey.setChannel(next),
      commitKey(key: GraphKeyframeEdit) {
        edit((clip, bone) => editGraphKeyframe(clip, bone, channel(), key), key.to)
      },
      interpolate(time: number, mode: 'linear' | 'catmullrom' | 'bezier') {
        edit((clip, bone) => setGraphInterpolation(clip, bone, channel(), time, mode), time)
      },
      commitHandle(
        time: number,
        axis: 0 | 1 | 2,
        side: 'left' | 'right',
        offset: { time: number; value: number }
      ) {
        edit(
          (clip, bone) => ({
            clip: setGraphBezierHandle(clip, bone, channel(), time, axis, side, offset),
            error: null
          }),
          time
        )
      },
      linkHandles(time: number, linked: boolean) {
        edit(
          (clip, bone) => ({
            clip: setGraphBezierLinked(clip, bone, channel(), time, linked),
            error: null
          }),
          time
        )
      }
    }
  }
}
