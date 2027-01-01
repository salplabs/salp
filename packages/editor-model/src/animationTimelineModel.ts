import {
  ANIMATION_EVENT_TRACK_NAMES,
  type AnimationEventTrackName
} from '@salplabs/model-viewer/core'
import { isKeyframeMap, type AnimationClip } from './animationDocument'
import { eventTrack, type AnimationEventValue } from './animationClip'

const ANIMATION_TRANSFORM_CHANNELS = ['position', 'rotation', 'scale'] as const
export type AnimationTransformChannel = (typeof ANIMATION_TRANSFORM_CHANNELS)[number]

type AnimationChannelMarker = {
  time: number
  bones: string[]
}

export type AnimationChannelLane = {
  channel: AnimationTransformChannel
  label: string
  markers: AnimationChannelMarker[]
}

export type AnimationEventDetail = {
  track: AnimationEventTrackName
  time: number
  value: AnimationEventValue
}

export type AnimationEventRow = {
  name: AnimationEventTrackName
  times: number[]
}

/** Build the three stable transform lanes shown by the animation timeline. */
export function animationChannelLanes(clip: AnimationClip | null): AnimationChannelLane[] {
  const lanes = ANIMATION_TRANSFORM_CHANNELS.map(channel => ({
    channel,
    label: channel[0]!.toUpperCase() + channel.slice(1),
    markers: [] as AnimationChannelMarker[]
  }))
  if (!clip) return lanes

  const byChannel = new Map<AnimationTransformChannel, Map<number, string[]>>(
    ANIMATION_TRANSFORM_CHANNELS.map(channel => [channel, new Map()])
  )
  for (const [boneName, bone] of Object.entries(clip.bones)) {
    for (const channel of ANIMATION_TRANSFORM_CHANNELS) {
      const value = bone[channel]
      if (value === undefined) continue
      const times = new Set<number>()
      if (isKeyframeMap(value)) {
        for (const stamp of Object.keys(value)) {
          const time = Number(stamp)
          if (Number.isFinite(time)) times.add(time)
        }
      } else {
        times.add(0)
      }
      const laneTimes = byChannel.get(channel)!
      for (const time of times) {
        const bones = laneTimes.get(time) ?? []
        bones.push(boneName)
        laneTimes.set(time, bones)
      }
    }
  }

  return lanes.map(lane => ({
    ...lane,
    markers: [...byChannel.get(lane.channel)!.entries()]
      .sort(([a], [b]) => a - b)
      .map(([time, bones]) => ({ time, bones: bones.sort((a, b) => a.localeCompare(b)) }))
  }))
}

export function animationEvents(clip: AnimationClip | null): AnimationEventDetail[] {
  if (!clip) return []
  const events: AnimationEventDetail[] = []
  for (const name of ANIMATION_EVENT_TRACK_NAMES) {
    const track = eventTrack(clip, name)
    if (!track) continue
    for (const [stamp, value] of Object.entries(track)) {
      const time = Number(stamp)
      if (Number.isFinite(time)) events.push({ track: name, time, value })
    }
  }
  return events.sort((a, b) => a.time - b.time || a.track.localeCompare(b.track))
}

/** Events already follow time order. Keep duplicate stamps on their own row. */
export function animationEventTimeline(clip: AnimationClip | null) {
  const events = animationEvents(clip)
  const rows: AnimationEventRow[] = clip
    ? ANIMATION_EVENT_TRACK_NAMES.map(name => ({ name, times: [] }))
    : []
  const times: number[] = []
  for (const event of events) {
    if (times.at(-1) !== event.time) times.push(event.time)
    rows.find(row => row.name === event.track)!.times.push(event.time)
  }
  return { events, rows, times }
}

export function eventValueText(value: AnimationEventValue): string {
  // Keep plain text readable, quoting strings the inspector would reinterpret.
  return typeof value === 'string' && parseAnimationEventValue(value) === value
    ? value
    : JSON.stringify(value)
}

export function parseAnimationEventValue(raw: string): AnimationEventValue {
  const trimmed = raw.trim()
  if (!trimmed) return ''
  try {
    return JSON.parse(trimmed) as AnimationEventValue
  } catch {
    return trimmed
  }
}

function eventDraftObject(raw: string): Record<string, unknown> | null {
  const parsed = parseAnimationEventValue(raw)
  return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
    ? { ...(parsed as Record<string, unknown>) }
    : null
}

export function eventDraftField(raw: string, name: string): string {
  const value = eventDraftObject(raw)?.[name]
  return typeof value === 'string' ? value : value == null ? '' : JSON.stringify(value)
}

export function updateEventDraftField(raw: string, name: string, nextValue: string): string {
  const next = eventDraftObject(raw) ?? {}
  if (!nextValue.trim()) delete next[name]
  else next[name] = nextValue
  return JSON.stringify(next)
}

export function eventDraftBoolean(raw: string, name: string): boolean {
  return eventDraftObject(raw)?.[name] === true
}

export function updateEventDraftBoolean(raw: string, name: string, value: boolean): string {
  const next = eventDraftObject(raw) ?? {}
  if (value) next[name] = true
  else delete next[name]
  return JSON.stringify(next)
}
