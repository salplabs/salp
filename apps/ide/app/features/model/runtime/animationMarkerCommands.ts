import type { Accessor, Setter } from '@solidjs/signals'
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
} from '@salplabs/editor-model'

type Context = {
  animationDocument: Accessor<AnimationDocument | null>
  selectedAnimation: Accessor<string | null>
  isElementLocked: (bone: string, cube?: number | null, locator?: string | null) => boolean
  setAnimateStatus: Setter<string | null>
  applyAnimationDocument: (next: AnimationDocument) => void
  setSelectedKeyframeTime: Setter<number | null>
  setAnimateTime: Setter<number>
  selectedAnimationMarker: Accessor<{
    channel: AnimationTransformChannel
    time: number
    bones: string[]
  } | null>
  setSelectedAnimationMarker: Setter<{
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
  setSelectedAnimateEvent: Setter<{ track: AnimationEventTrackName; time: number } | null>
  writeEventDraftValue: Setter<string>
  writeEventDraftTrack: Setter<'particle_effects' | 'sound_effects' | 'timeline'>
  writeEventDraftTime: Setter<string>
  commitAnimationEvent(
    draft: { track: AnimationEventTrackName; time: number; value: AnimationEventValue },
    selected: { track: AnimationEventTrackName; time: number } | null
  ): void
  animationEdits: AnimationEditingSession
  onAnimateSeek: (time: number, options?: { select?: boolean; emit?: boolean }) => void
  removeSelectedAnimationEvent(selected: { track: AnimationEventTrackName; time: number }): void
  timelinePoseExpanded: Accessor<boolean>
  setTimelinePoseExpanded: Setter<boolean>
  persistModelEditLayout: () => void
  timelineEventsExpanded: Accessor<boolean>
  setTimelineEventsExpanded: Setter<boolean>
  setTimelineZoom: Setter<number>
}
export function createAnimationMarkerCommands(bindings: Context) {
  function onAnimateMoveKeyframe(payload: { from: number; to: number; bones?: string[] }) {
    const doc = bindings.animationDocument()
    const id = bindings.selectedAnimation()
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
    if (nextClip === clip) {
      bindings.setAnimateStatus(
        `Cannot move the key at ${payload.to.toFixed(2)}s: the destination already has authored data.`
      )
      return
    }
    bindings.applyAnimationDocument({
      ...doc,
      animations: { ...doc.animations, [id]: nextClip }
    })
    const destination = roundedAnimationTime(payload.to)
    bindings.setSelectedKeyframeTime(destination)
    bindings.setAnimateTime(destination)
    const selectedAnimationMarkerValue1 = bindings.selectedAnimationMarker()
    if (
      selectedAnimationMarkerValue1 &&
      Math.abs(selectedAnimationMarkerValue1.time - payload.from) < 1e-6
    ) {
      bindings.setSelectedAnimationMarker({ ...selectedAnimationMarkerValue1, time: destination })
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
    bindings.setSelectedAnimateEvent(null)
    bindings.writeEventDraftValue('')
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
      bindings.setAnimateStatus(`An event already exists on ${track} at ${time.toFixed(2)}s.`)
      return
    }
    bindings.setSelectedAnimateEvent(null)
    bindings.writeEventDraftTrack(track)
    bindings.writeEventDraftTime(String(time))
    bindings.writeEventDraftValue(eventValueText(defaultAnimationEventValue(track)))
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
      bindings.setAnimateStatus(result.message)
      return
    }
    if (result.status !== 'changed' || !result.event) return
    const event = result.event
    bindings.setSelectedAnimateEvent({ track: event.track, time: event.time })
    bindings.writeEventDraftTrack(event.track)
    bindings.writeEventDraftTime(String(event.time))
    bindings.onAnimateSeek(payload.to, { emit: true })
  }

  function onAnimateRemoveEvent(payload: { track: string; time: number }) {
    if (!ANIMATION_EVENT_TRACK_NAMES.includes(payload.track as AnimationEventTrackName)) return
    bindings.setSelectedAnimateEvent({
      track: payload.track as AnimationEventTrackName,
      time: payload.time
    })
    bindings.removeSelectedAnimationEvent({
      track: payload.track as AnimationEventTrackName,
      time: payload.time
    })
  }

  function toggleTimelinePoseRows() {
    bindings.setTimelinePoseExpanded(!bindings.timelinePoseExpanded())
    bindings.persistModelEditLayout()
  }

  function toggleTimelineEventRows() {
    bindings.setTimelineEventsExpanded(!bindings.timelineEventsExpanded())
    bindings.persistModelEditLayout()
  }

  function updateTimelineZoom(value: number) {
    bindings.setTimelineZoom(Math.min(16, Math.max(1, value)))
    bindings.persistModelEditLayout()
  }

  function onAnimateRemoveMarker(marker: {
    channel: AnimationTransformChannel
    time: number
    bones: string[]
  }) {
    const doc = bindings.animationDocument()
    const id = bindings.selectedAnimation()
    if (!doc || !id) return
    const clip = doc.animations[id]
    if (!clip) return
    const editableBones = marker.bones.filter(bone => !bindings.isElementLocked(bone))
    if (editableBones.length === 0) {
      bindings.setAnimateStatus('The selected transform marker is locked.')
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
    if (nextClip === clip) {
      bindings.setAnimateStatus(
        'The selected transform marker contains no editable channel values.'
      )
      return
    }
    bindings.applyAnimationDocument({
      ...doc,
      animations: { ...doc.animations, [id]: nextClip }
    })
    bindings.setSelectedAnimationMarker(null)
    bindings.setSelectedKeyframeTime(null)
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
