import { type AnimationEventTrackName } from '@salplabs/model-viewer/core'
import {
  mergeAnimationDocuments,
  type AnimationClip,
  type AnimationDocument
} from './animationDocument'
import { inferredAnimationLength, roundedAnimationTime as stamp } from './animationClip'
import { moveAnimationEvent, removeAnimationEvent, setAnimationEvent } from './animationEvents'
import { animationEvents, type AnimationEventDetail } from './animationTimelineModel'

type AnimationEventSelection = { track: AnimationEventTrackName; time: number }
type AnimationEditingTarget = {
  document: AnimationDocument
  animationId: string | null
  /** The host captures its existing document/resource activation, never another copy. */
  isCurrent(): boolean
}
type AnimationEditingPorts = {
  capture(): AnimationEditingTarget | null
  apply(document: AnimationDocument): void
  /** History stays with the canonical multi-file resource, including geometry edits. */
  undo(): void | Promise<void>
  redo(): void | Promise<void>
}
type AnimationEventEdit =
  | { status: 'changed'; event: AnimationEventDetail | null; length: number }
  | { status: 'blocked'; message: string }
  | { status: 'unchanged' | 'stale' }
type AnimationImport =
  | {
      status: 'changed'
      document: AnimationDocument
      path: string
      selectedAnimation: string | null
      message: string
    }
  | { status: 'blocked'; message: string }
  | { status: 'stale' }

const at = (left: number, right: number) => Math.abs(left - right) < 1e-6

/** Domain commands capture and publish through the host's canonical animation owner. */
export class AnimationEditingSession {
  private importRequest = 0
  constructor(private readonly ports: AnimationEditingPorts) {}

  cancelPending(): void {
    this.importRequest++
  }
  undo(): void | Promise<void> {
    return this.ports.undo()
  }
  redo(): void | Promise<void> {
    return this.ports.redo()
  }

  private selected() {
    const target = this.ports.capture()
    const id = target?.animationId
    const clip = id ? target?.document.animations[id] : null
    return target && id && clip ? { target, id, clip } : null
  }

  private publish(
    target: AnimationEditingTarget,
    id: string,
    clip: AnimationClip,
    event: AnimationEventDetail | null
  ): AnimationEventEdit {
    if (!target.isCurrent()) return { status: 'stale' }
    this.ports.apply({
      ...target.document,
      animations: { ...target.document.animations, [id]: clip }
    })
    return { status: 'changed', event, length: inferredAnimationLength(clip) }
  }

  editEvent(
    draft: AnimationEventDetail,
    selected: AnimationEventSelection | null
  ): AnimationEventEdit {
    const current = this.selected()
    if (!current || !Number.isFinite(draft.time) || draft.time < 0) return { status: 'unchanged' }
    const { target, id, clip } = current
    const events = animationEvents(clip)
    const matches = selected
      ? events.filter(event => event.track === selected.track && event.time === selected.time)
      : []
    if (matches.length > 1)
      return {
        status: 'blocked',
        message:
          'Multiple events share this timestamp. Resolve the duplicate keys in the animation file before editing.'
      }
    const source = matches[0]
    if (selected && !source) return { status: 'unchanged' }
    const inPlace = source?.track === draft.track && source.time === draft.time
    const time = inPlace ? draft.time : stamp(draft.time)
    const occupied =
      !inPlace &&
      events.find(event => event !== source && event.track === draft.track && at(event.time, time))
    if (occupied)
      return {
        status: 'blocked',
        message: `Cannot place another ${occupied.track} event at ${time.toFixed(2)}s.`
      }
    let next = clip
    if (source && !inPlace) next = removeAnimationEvent(next, source.track, source.time)
    next = setAnimationEvent(next, draft.track, time, draft.value)
    return this.publish(target, id, next, { track: draft.track, time, value: draft.value })
  }

  removeEvent(selected: AnimationEventSelection | null): AnimationEventEdit {
    const current = this.selected()
    if (!current || !selected) return { status: 'unchanged' }
    const { target, id, clip } = current
    if (
      !animationEvents(clip).some(
        event => event.track === selected.track && at(event.time, selected.time)
      )
    )
      return { status: 'unchanged' }
    return this.publish(target, id, removeAnimationEvent(clip, selected.track, selected.time), null)
  }

  duplicateEvent(selected: AnimationEventSelection | null): AnimationEventEdit {
    const current = this.selected()
    if (!current || !selected) return { status: 'unchanged' }
    const { target, id, clip } = current
    const events = animationEvents(clip)
    const source = events.find(
      event => event.track === selected.track && at(event.time, selected.time)
    )
    if (!source) return { status: 'unchanged' }
    const occupied = new Set(
      events.filter(event => event.track === selected.track).map(event => stamp(event.time))
    )
    let time = selected.time
    do {
      const next = stamp(time + 0.05)
      if (!Number.isFinite(next) || next <= time)
        return { status: 'blocked', message: 'Cannot represent a later event time.' }
      time = next
    } while (occupied.has(time))
    return this.publish(target, id, setAnimationEvent(clip, selected.track, time, source.value), {
      ...source,
      time
    })
  }

  moveEvent(track: AnimationEventTrackName, from: number, to: number): AnimationEventEdit {
    const current = this.selected()
    if (!current) return { status: 'unchanged' }
    const { target, id, clip } = current
    const time = stamp(to)
    const result = moveAnimationEvent(clip, track, from, time)
    if (result.conflict)
      return {
        status: 'blocked',
        message: `Cannot move the ${track} event: the destination already has an event.`
      }
    if (!result.changed) return { status: 'unchanged' }
    const event =
      animationEvents(result.clip).find(event => event.track === track && at(event.time, time)) ??
      null
    return this.publish(target, id, result.clip, event)
  }

  async importClips(
    load: () => Promise<{ document: AnimationDocument; path: string } | null>
  ): Promise<AnimationImport> {
    const request = ++this.importRequest
    const target = this.ports.capture()
    if (!target) return { status: 'stale' }
    const isCurrent = () => request === this.importRequest && target.isCurrent()
    try {
      const incoming = await load()
      if (!isCurrent()) return { status: 'stale' }
      if (!incoming)
        return {
          status: 'blocked',
          message: 'No other linked animation file is available to import.'
        }
      const name = incoming.path.split('/').pop() ?? incoming.path
      const count = Object.keys(incoming.document.animations).length
      if (!count) return { status: 'blocked', message: `No clips found in ${name}.` }
      const previousIds = new Set(Object.keys(target.document.animations))
      const prefix = name.replace(/\.[^.]+$/, '').replace(/[^A-Za-z0-9_.-]+/g, '_')
      const document = mergeAnimationDocuments(target.document, incoming.document, { prefix })
      this.ports.apply(document)
      return {
        status: 'changed',
        document,
        path: incoming.path,
        selectedAnimation:
          Object.keys(document.animations).find(id => !previousIds.has(id)) ?? target.animationId,
        message: `Imported ${count} clip${count === 1 ? '' : 's'} from ${name}.`
      }
    } catch (error) {
      return isCurrent()
        ? { status: 'blocked', message: error instanceof Error ? error.message : String(error) }
        : { status: 'stale' }
    }
  }
}
