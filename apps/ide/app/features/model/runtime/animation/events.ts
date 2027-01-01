import { createSignal } from '@solidjs/signals'
import {
  ANIMATION_EVENT_TRACK_NAMES,
  eventDraftBoolean,
  eventDraftField,
  eventValueText,
  parseAnimationEventValue,
  updateEventDraftBoolean,
  updateEventDraftField,
  type AnimationEventTrackName,
  type AnimationEventValue
} from '@salplabs/editor-model'
import type { ModelAnimationBindingOptions } from '../../modelAnimationBindingTypes'
import type { ActiveClip } from './activeClip'
import type { EditedAnimation } from './animationDocument'
import type { AnimationClock } from './clock'
import type { KeySelection } from './keySelection'
import type { Seeking } from './seeking'

type EventPlace = { track: AnimationEventTrackName; time: number }
type Event = EventPlace & { value: AnimationEventValue }

const isEventTrack = (track: string): track is AnimationEventTrackName =>
  (ANIMATION_EVENT_TRACK_NAMES as readonly string[]).includes(track)

/** Particles, sounds and commands of the clip, and the form that edits the selected one. */
export function createAnimationEvents(
  { setAnimateStatus }: ModelAnimationBindingOptions,
  {
    active,
    clock,
    keys,
    seeking,
    animation
  }: {
    active: ActiveClip
    clock: AnimationClock
    keys: KeySelection
    seeking: Seeking
    animation: EditedAnimation
  }
) {
  const [selected, setSelected] = createSignal<EventPlace | null>(null)
  const [draftTrack, setDraftTrack] = createSignal<AnimationEventTrackName>('timeline')
  const [draftTime, setDraftTime] = createSignal('0')
  const [draftValue, setDraftValue] = createSignal('')

  function fillDraft({ track, time, value }: Event) {
    setDraftTrack(track)
    setDraftTime(String(time))
    setDraftValue(eventValueText(value))
  }

  function findEvent(track: string, time: number) {
    return active
      .events()
      .find(event => event.track === track && Math.abs(event.time - time) < 1e-6)
  }

  function selectEvent(event: Event) {
    keys.setMarker(null)
    keys.setTime(null)
    setSelected({ track: event.track, time: event.time })
    fillDraft(event)
    seeking.seek(event.time, { emit: true })
  }

  function clear() {
    setSelected(null)
    setDraftValue('')
  }

  /** Writes the form, or `draft`, in place of the selected event. */
  function commit(
    draft: Event = {
      track: draftTrack(),
      time: Number(draftTime()),
      value: parseAnimationEventValue(draftValue())
    },
    replaced = selected()
  ) {
    const result = animation.edits.editEvent(draft, replaced)
    if (result.status === 'blocked') {
      setAnimateStatus(result.message)
      return
    }
    if (result.status !== 'changed' || !result.event) return
    setSelected({ track: result.event.track, time: result.event.time })
    setDraftTime(String(result.event.time))
    clock.setAnimateLength(Math.max(clock.animateLength(), result.length))
    seeking.seek(result.event.time, { emit: true })
  }

  function remove(place = selected()) {
    if (animation.edits.removeEvent(place).status === 'changed') clear()
  }

  return {
    selected,
    draftTrack,
    setDraftTrack,
    draftTime,
    setDraftTime,
    draftValue,
    setDraftValue,
    draftField: (name: string) => eventDraftField(draftValue(), name),
    setDraftField: (name: string, raw: string) =>
      setDraftValue(updateEventDraftField(draftValue(), name, raw)),
    draftFlag: (name: string) => eventDraftBoolean(draftValue(), name),
    setDraftFlag: (name: string, value: boolean) =>
      setDraftValue(updateEventDraftBoolean(draftValue(), name, value)),
    clear,
    commit,
    removeSelected: () => remove(),

    duplicateSelected() {
      const result = animation.edits.duplicateEvent(selected())
      if (result.status !== 'changed' || !result.event) return
      setSelected({ track: result.event.track, time: result.event.time })
      fillDraft(result.event)
      clock.setAnimateLength(Math.max(clock.animateLength(), result.length))
      seeking.seek(result.event.time, { emit: true })
    },

    selectAt({ track, time }: { track: string; time: number }) {
      const event = findEvent(track, time)
      if (event) selectEvent(event)
    },

    add({ track, time: rawTime }: { track: string; time: number }) {
      if (!isEventTrack(track)) return
      const time = Math.max(0, Math.round(rawTime * 100) / 100)
      const existing = findEvent(track, time)
      if (existing) {
        selectEvent(existing)
        setAnimateStatus(`An event already exists on ${track} at ${time.toFixed(2)}s.`)
        return
      }
      const event: Event = { track, time, value: track === 'timeline' ? '' : { effect: '' } }
      setSelected(null)
      fillDraft(event)
      commit(event, null)
    },

    move({ track, from, to }: { track: string; from: number; to: number }) {
      if (!isEventTrack(track)) return
      const result = animation.edits.moveEvent(track, from, to)
      if (result.status === 'blocked') {
        setAnimateStatus(result.message)
        return
      }
      if (result.status !== 'changed' || !result.event) return
      setSelected({ track: result.event.track, time: result.event.time })
      setDraftTrack(result.event.track)
      setDraftTime(String(result.event.time))
      seeking.seek(to, { emit: true })
    },

    removeAt({ track, time }: { track: string; time: number }) {
      if (!isEventTrack(track)) return
      setSelected({ track, time })
      remove({ track, time })
    }
  }
}
export type AnimationEvents = ReturnType<typeof createAnimationEvents>
