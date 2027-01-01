import type { Accessor, Setter } from '@solidjs/signals'
import {
  type AnimationEditingSession,
  eventValueText,
  parseAnimationEventValue,
  type AnimationEventTrackName,
  type AnimationEventValue
} from '@salplabs/editor-model'

type Context = {
  animationEdits: AnimationEditingSession
  eventDraftTrack: Accessor<'particle_effects' | 'sound_effects' | 'timeline'>
  writeEventDraftTrack: Setter<'particle_effects' | 'sound_effects' | 'timeline'>
  eventDraftTime: Accessor<string>
  writeEventDraftTime: Setter<string>
  eventDraftValue: Accessor<string>
  writeEventDraftValue: Setter<string>
  selectedAnimateEvent: Accessor<{ track: AnimationEventTrackName; time: number } | null>
  setSelectedAnimateEvent: Setter<{ track: AnimationEventTrackName; time: number } | null>
  setAnimateStatus: Setter<string | null>
  animateLength: Accessor<number>
  setAnimateLength: Setter<number>
  onAnimateSeek: (time: number, options?: { select?: boolean; emit?: boolean }) => void
}
export function createAnimationEvents(bindings: Context) {
  function commitAnimationEvent(
    draft: { track: AnimationEventTrackName; time: number; value: AnimationEventValue } = {
      track: bindings.eventDraftTrack(),
      time: Number(bindings.eventDraftTime()),
      value: parseAnimationEventValue(bindings.eventDraftValue())
    },
    selected = bindings.selectedAnimateEvent()
  ) {
    const result = bindings.animationEdits.editEvent(draft, selected)
    if (result.status === 'blocked') {
      bindings.setAnimateStatus(result.message)
      return
    }
    if (result.status !== 'changed' || !result.event) return
    bindings.setSelectedAnimateEvent({ track: result.event.track, time: result.event.time })
    bindings.writeEventDraftTime(String(result.event.time))
    bindings.setAnimateLength(Math.max(bindings.animateLength(), result.length))
    bindings.onAnimateSeek(result.event.time, { emit: true })
  }

  function removeSelectedAnimationEvent(selected = bindings.selectedAnimateEvent()) {
    if (bindings.animationEdits.removeEvent(selected).status !== 'changed') return
    bindings.setSelectedAnimateEvent(null)
    bindings.writeEventDraftValue('')
  }

  function duplicateSelectedAnimationEvent() {
    const result = bindings.animationEdits.duplicateEvent(bindings.selectedAnimateEvent())
    if (result.status !== 'changed' || !result.event) return
    const event = result.event
    bindings.setSelectedAnimateEvent({ track: event.track, time: event.time })
    bindings.writeEventDraftTrack(event.track)
    bindings.writeEventDraftTime(String(event.time))
    bindings.writeEventDraftValue(eventValueText(event.value))
    bindings.setAnimateLength(Math.max(bindings.animateLength(), result.length))
    bindings.onAnimateSeek(event.time, { emit: true })
  }

  return { commitAnimationEvent, removeSelectedAnimationEvent, duplicateSelectedAnimationEvent }
}
