import type { Accessor, Signal } from '@solidjs/signals'
import {
  ANIMATION_EVENT_TRACK_NAMES,
  type AnimationEditingSession,
  type AnimationEventDetail,
  eventValueText,
  moveKeyframe,
  roundedAnimationTime,
  removeAnimationChannelClusterAt,
  type AnimationDocument,
  type AnimationEventTrackName,
  type AnimationEventValue,
  type AnimationTransformChannel
} from '@salpland/editor-model'
import { jsonEquals } from '@salpland/json-source/jsonEquals'

type Context = {
  animationDocument: Signal<AnimationDocument | null>
  selectedAnimation: Signal<string | null>
  isElementLocked: (bone: string, cube?: number | null, locator?: string | null) => boolean
  animateStatus: Signal<string | null>
  applyAnimationDocument: (next: AnimationDocument) => void
  selectedKeyframeTime: Signal<number | null>
  animateTime: Signal<number>
  selectedAnimationMarker: Signal<{
    channel: AnimationTransformChannel
    time: number
    bones: string[]
  } | null>
  emitState: () => void
  animateEvents: Accessor<AnimationEventDetail[]>
  selectAnimateEvent: (event: {
    track: AnimationEventTrackName
    time: number
    value: AnimationEventValue
  }) => void
  selectedAnimateEvent: Signal<{ track: AnimationEventTrackName; time: number } | null>
  eventDraftValue: Signal<string>
  eventDraftTrack: Signal<'particle_effects' | 'sound_effects' | 'timeline'>
  eventDraftTime: Signal<string>
  commitAnimationEvent(
    draft: { track: AnimationEventTrackName; time: number; value: AnimationEventValue },
    selected: { track: AnimationEventTrackName; time: number } | null
  ): void
  animationEdits: AnimationEditingSession
  onAnimateSeek: (time: number, options?: { select?: boolean; emit?: boolean }) => void
  removeSelectedAnimationEvent(selected: { track: AnimationEventTrackName; time: number }): void
  timelinePoseExpanded: Signal<boolean>
  persistModelEditLayout: () => void
  timelineEventsExpanded: Signal<boolean>
  timelineZoom: Signal<number>
}
export function createAnimationMarkerCommands(bindings: Context) {
  function onAnimateMoveKeyframe(payload: { from: number; to: number; bones?: string[] }) {
    const doc = bindings.animationDocument[0]()
    const id = bindings.selectedAnimation[0]()
    if (!doc || !id) return
    const clip = doc.animations[id]
    if (!clip) return
    const lockedBones = Object.keys(clip.bones).filter(bone => bindings.isElementLocked(bone))
    const nextClip = moveKeyframe(
      clip,
      payload.from,
      payload.to,
      payload.bones ?? null,
      lockedBones.length > 0 ? { excludeBones: lockedBones } : undefined
    )
    if (jsonEquals(nextClip, clip)) {
      bindings.animateStatus[1](
        `Cannot move the key at ${payload.to.toFixed(2)}s: the destination already has authored data.`
      )
      return
    }
    bindings.applyAnimationDocument({
      ...doc,
      animations: { ...doc.animations, [id]: nextClip }
    })
    const destination = roundedAnimationTime(payload.to)
    bindings.selectedKeyframeTime[1](destination)
    bindings.animateTime[1](destination)
    const selectedAnimationMarkerValue1 = bindings.selectedAnimationMarker[0]()
    if (
      selectedAnimationMarkerValue1 &&
      Math.abs(selectedAnimationMarkerValue1.time - payload.from) < 1e-6
    ) {
      bindings.selectedAnimationMarker[1]({ ...selectedAnimationMarkerValue1, time: destination })
    }
    bindings.emitState()
  }

  function onAnimateSelectEvent(payload: { track: string; time: number }) {
    if (!ANIMATION_EVENT_TRACK_NAMES.includes(payload.track as AnimationEventTrackName)) return
    const event = bindings
      .animateEvents()
      .find(entry => entry.track === payload.track && Math.abs(entry.time - payload.time) < 1e-6)
    if (event) bindings.selectAnimateEvent(event)
  }

  function clearSelectedAnimateEvent() {
    bindings.selectedAnimateEvent[1](null)
    bindings.eventDraftValue[1]('')
  }

  function defaultAnimationEventValue(track: AnimationEventTrackName): AnimationEventValue {
    if (track === 'particle_effects' || track === 'sound_effects') return { effect: '' }
    return ''
  }

  function onAnimateAddEvent(payload: { track: string; time: number }) {
    if (!ANIMATION_EVENT_TRACK_NAMES.includes(payload.track as AnimationEventTrackName)) return
    const track = payload.track as AnimationEventTrackName
    const time = Math.max(0, Math.round(payload.time * 100) / 100)
    const existing = bindings
      .animateEvents()
      .find(event => event.track === track && Math.abs(event.time - time) < 1e-6)
    if (existing) {
      bindings.selectAnimateEvent(existing)
      bindings.animateStatus[1](`An event already exists on ${track} at ${time.toFixed(2)}s.`)
      return
    }
    bindings.selectedAnimateEvent[1](null)
    bindings.eventDraftTrack[1](track)
    bindings.eventDraftTime[1](String(time))
    bindings.eventDraftValue[1](eventValueText(defaultAnimationEventValue(track)))
    bindings.commitAnimationEvent({ track, time, value: defaultAnimationEventValue(track) }, null)
  }

  function onAnimateMoveEvent(payload: { track: string; from: number; to: number }) {
    if (!ANIMATION_EVENT_TRACK_NAMES.includes(payload.track as AnimationEventTrackName)) return
    const result = bindings.animationEdits.moveEvent(
      payload.track as AnimationEventTrackName,
      payload.from,
      payload.to
    )
    if (result.status === 'blocked') {
      bindings.animateStatus[1](result.message)
      return
    }
    if (result.status !== 'changed' || !result.event) return
    const event = result.event
    bindings.selectedAnimateEvent[1]({ track: event.track, time: event.time })
    bindings.eventDraftTrack[1](event.track)
    bindings.eventDraftTime[1](String(event.time))
    bindings.onAnimateSeek(payload.to, { emit: true })
  }

  function onAnimateRemoveEvent(payload: { track: string; time: number }) {
    if (!ANIMATION_EVENT_TRACK_NAMES.includes(payload.track as AnimationEventTrackName)) return
    bindings.selectedAnimateEvent[1]({
      track: payload.track as AnimationEventTrackName,
      time: payload.time
    })
    bindings.removeSelectedAnimationEvent({
      track: payload.track as AnimationEventTrackName,
      time: payload.time
    })
  }

  function toggleTimelinePoseRows() {
    bindings.timelinePoseExpanded[1](!bindings.timelinePoseExpanded[0]())
    bindings.persistModelEditLayout()
  }

  function toggleTimelineEventRows() {
    bindings.timelineEventsExpanded[1](!bindings.timelineEventsExpanded[0]())
    bindings.persistModelEditLayout()
  }

  function updateTimelineZoom(value: number) {
    bindings.timelineZoom[1](Math.min(16, Math.max(1, value)))
    bindings.persistModelEditLayout()
  }

  function onAnimateRemoveMarker(marker: {
    channel: AnimationTransformChannel
    time: number
    bones: string[]
  }) {
    const doc = bindings.animationDocument[0]()
    const id = bindings.selectedAnimation[0]()
    if (!doc || !id) return
    const clip = doc.animations[id]
    if (!clip) return
    const editableBones = marker.bones.filter(bone => !bindings.isElementLocked(bone))
    if (editableBones.length === 0) {
      bindings.animateStatus[1]('The selected transform marker is locked.')
      return
    }
    const nextClip = removeAnimationChannelClusterAt(
      clip,
      marker.channel,
      marker.time,
      marker.bones,
      {
        excludeBones: marker.bones.filter(bone => bindings.isElementLocked(bone))
      }
    )
    if (jsonEquals(nextClip, clip)) {
      bindings.animateStatus[1](
        'The selected transform marker contains no editable channel values.'
      )
      return
    }
    bindings.applyAnimationDocument({
      ...doc,
      animations: { ...doc.animations, [id]: nextClip }
    })
    bindings.selectedAnimationMarker[1](null)
    bindings.selectedKeyframeTime[1](null)
    bindings.emitState()
  }

  return {
    clearSelectedAnimateEvent,
    onAnimateMoveKeyframe,
    onAnimateSelectEvent,
    onAnimateAddEvent,
    onAnimateMoveEvent,
    onAnimateRemoveEvent,
    toggleTimelinePoseRows,
    toggleTimelineEventRows,
    updateTimelineZoom,
    onAnimateRemoveMarker
  }
}
