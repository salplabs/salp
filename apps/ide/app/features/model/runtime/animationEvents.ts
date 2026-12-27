import type { Signal } from '@solidjs/signals'
import {
  type AnimationEditingSession,
  eventValueText,
  parseAnimationEventValue,
  type AnimationEventTrackName,
  type AnimationEventValue
} from '@salpland/editor-model'

type Context = {
  animationEdits: AnimationEditingSession
  eventDraftTrack: Signal<'particle_effects' | 'sound_effects' | 'timeline'>
  eventDraftTime: Signal<string>
  eventDraftValue: Signal<string>
  selectedAnimateEvent: Signal<{ track: AnimationEventTrackName; time: number } | null>
  animateStatus: Signal<string | null>
  animateLength: Signal<number>
  onAnimateSeek: (time: number, options?: { select?: boolean; emit?: boolean }) => void
}
export function createAnimationEvents(bindings: Context) {
  function commitAnimationEvent(
    draft: { track: AnimationEventTrackName; time: number; value: AnimationEventValue } = {
      track: bindings.eventDraftTrack[0](),
      time: Number(bindings.eventDraftTime[0]()),
      value: parseAnimationEventValue(bindings.eventDraftValue[0]())
    },
    selected = bindings.selectedAnimateEvent[0]()
  ) {
    const result = bindings.animationEdits.editEvent(draft, selected)
    if (result.status === 'blocked') {
      bindings.animateStatus[1](result.message)
      return
    }
    if (result.status !== 'changed' || !result.event) return
    bindings.selectedAnimateEvent[1]({ track: result.event.track, time: result.event.time })
    bindings.eventDraftTime[1](String(result.event.time))
    bindings.animateLength[1](Math.max(bindings.animateLength[0](), result.length))
    bindings.onAnimateSeek(result.event.time, { emit: true })
  }

  function removeSelectedAnimationEvent(selected = bindings.selectedAnimateEvent[0]()) {
    if (bindings.animationEdits.removeEvent(selected).status !== 'changed') return
    bindings.selectedAnimateEvent[1](null)
    bindings.eventDraftValue[1]('')
  }

  function duplicateSelectedAnimationEvent() {
    const result = bindings.animationEdits.duplicateEvent(bindings.selectedAnimateEvent[0]())
    if (result.status !== 'changed' || !result.event) return
    const event = result.event
    bindings.selectedAnimateEvent[1]({ track: event.track, time: event.time })
    bindings.eventDraftTrack[1](event.track)
    bindings.eventDraftTime[1](String(event.time))
    bindings.eventDraftValue[1](eventValueText(event.value))
    bindings.animateLength[1](Math.max(bindings.animateLength[0](), result.length))
    bindings.onAnimateSeek(event.time, { emit: true })
  }

  return { commitAnimationEvent, removeSelectedAnimationEvent, duplicateSelectedAnimationEvent }
}
