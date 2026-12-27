import {
  animationEventTracks,
  isKeyframeMap,
  ANIMATION_EVENT_TRACK_NAMES,
  type AnimationClip,
  type AnimationEventTrackName,
  type AnimationEventValue
} from './animationEditor'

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

type AnimationEventRow = {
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
  return animationEventTracks(clip)
    .flatMap(({ name, track }) =>
      Object.entries(track).flatMap(([stamp, value]) => {
        const time = Number(stamp)
        return Number.isFinite(time) ? [{ track: name, time, value }] : []
      })
    )
    .sort((a, b) => a.time - b.time || a.track.localeCompare(b.track))
}

export function animationEventTimes(clip: AnimationClip | null): number[] {
  return [...new Set(animationEvents(clip).map(event => event.time))].sort((a, b) => a - b)
}

export function animationEventRows(clip: AnimationClip | null): AnimationEventRow[] {
  if (!clip) return []
  const tracks = new Map(animationEventTracks(clip).map(({ name, track }) => [name, track]))
  return ANIMATION_EVENT_TRACK_NAMES.map(name => ({
    name,
    times: Object.keys(tracks.get(name) ?? {})
      .map(Number)
      .filter(Number.isFinite)
      .sort((a, b) => a - b)
  }))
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
