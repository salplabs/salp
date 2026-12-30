import {
  childPointer,
  jsoncNodeValue,
  removeJsoncNode,
  renameJsoncProperty,
  replaceJsoncValue
} from '@salpland/json-source'
import { isJsonObject, putJsoncValue } from './jsoncEdits'

export type TimedChange<T> =
  | { kind: 'add'; time: string; value: T }
  | { kind: 'remove'; from: string }
  | { kind: 'edit'; from: string; time: string; value?: T }

const seconds = (key: string) => /^\d+(\.\d+)?$/.test(key) && Number.isFinite(Number(key))
const commands = (value: unknown): value is string | string[] =>
  typeof value === 'string' ||
  (Array.isArray(value) && value.every(line => typeof line === 'string'))
const weight = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value)

/** Preserve the spelling of timestamps and reject numerically equivalent destinations. */
export function validTrack<T>(
  track: unknown,
  valid: (value: unknown) => value is T
): track is Record<string, T> {
  if (!isJsonObject(track)) return false
  const keys = Object.keys(track)
  return (
    keys.every(key => seconds(key) && valid(track[key])) &&
    new Set(keys.map(Number)).size === keys.length
  )
}

function changeTrack<T>(
  source: string,
  owner: string,
  field: string,
  change: TimedChange<T>,
  valid: (value: unknown) => value is T
): string | null {
  const pointer = childPointer(owner, field)
  const raw = jsoncNodeValue(source, pointer)
  const track = raw === undefined ? {} : raw
  if (!validTrack(track, valid)) return null
  const from = change.kind === 'add' ? null : change.from
  if (from !== null && !Object.hasOwn(track, from)) return null
  if (change.kind === 'remove')
    return Object.keys(track).length === 1
      ? removeJsoncNode(source, pointer)
      : removeJsoncNode(source, childPointer(pointer, change.from))
  const { time, value } = change
  if (
    !seconds(time) ||
    Object.keys(track).some(key => key !== from && Number(key) === Number(time))
  )
    return null
  if (value !== undefined && !valid(value)) return null
  if (change.kind === 'add') return putJsoncValue(source, owner, [field, time], change.value)
  const next =
    change.from === time
      ? source
      : renameJsoncProperty(source, childPointer(pointer, change.from), time)
  if (!next || value === undefined) return next
  const target = childPointer(pointer, time)
  const before = track[change.from]
  if (Array.isArray(before) && Array.isArray(value) && before.length === value.length) {
    let result: string | null = next
    for (const [index, line] of value.entries())
      if (result && before[index] !== line)
        result = replaceJsoncValue(result, childPointer(target, index), line)
    return result
  }
  return replaceJsoncValue(next, target, value)
}

export function readServerTimeline(source: string, id: string) {
  const clip = jsoncNodeValue(source, childPointer('/animations', id))
  if (!isJsonObject(clip)) return null
  const track = clip.timeline === undefined ? {} : clip.timeline
  return validTrack(track, commands) ? track : null
}

export function editServerTimeline(
  source: string,
  id: string,
  change: TimedChange<string | string[]>
) {
  const owner = childPointer('/animations', id)
  if (!readServerTimeline(source, id)) return null
  return changeTrack(source, owner, 'timeline', change, commands)
}

export const validBlendCurve = (value: unknown) => validTrack(value, weight)
export function editBlendCurve(source: string, state: string, change: TimedChange<number>) {
  return changeTrack(source, state, 'blend_transition', change, weight)
}
