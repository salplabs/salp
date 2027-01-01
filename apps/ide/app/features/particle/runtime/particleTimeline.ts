import { createMemo, createSignal } from '@solidjs/signals'
import { childPointer } from '@salplabs/json-source'
import {
  gradientKey,
  gradientStopsToObject,
  parseGradientStops,
  particleComponentPointer,
  particleEmitterSpans,
  type ParticleEffectEdit,
  type ParticleGradientStop,
  type ParticleSectionId
} from '@salplabs/editor-particle'
import { particleAge } from '@salplabs/particle-renderer/core'
import type { ParticlePathPoint } from '@salplabs/particle-renderer'
import { adjacentTimelineTime } from '@salplabs/ui'
import type { TimelineSurfaceTrack } from '~/features/timeline/timelineContracts'
import type { ParticleDocument } from './particleDocument'
import type { ParticleTraces } from './particleTraces'
import type { ParticleTransport } from './particleTransport'

type ParticleTimelineOwner = 'emitter' | 'particle'
/** What is picked in the dock; its exact values open in a popover beside it. */
type ParticleTimelinePick =
  | { kind: 'event'; owner: ParticleTimelineOwner; key: string }
  | { kind: 'stop'; time: string }

export const TINT_POINTER = particleComponentPointer('particle_appearance_tinting', 'color')
const EVENTS = '/particle_effect/events'
const timelinePointer = (owner: ParticleTimelineOwner) =>
  particleComponentPointer(`${owner}_lifetime_events`, 'timeline')
const sameTime = (left: string | number, right: string | number) =>
  Math.abs(Number(left) - Number(right)) < 1e-4
const object = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}

/** Which recipe section a lane of the particle clock shows. */
const LANE_SECTION: Record<string, ParticleSectionId> = {
  emitting: 'emit',
  alive: 'emit',
  color: 'color',
  opacity: 'color',
  size: 'look',
  flipbook: 'look',
  speed: 'motion'
}

/**
 * The Timeline's two clocks: the effect from its start, and one particle from
 * birth to death. Lanes come from the trace, so they show what the game does
 * rather than what the file says; events and color stops edit the file.
 */
export function createParticleTimeline(options: {
  document: ParticleDocument
  transport: ParticleTransport
  traces: ParticleTraces
  reveal(section: ParticleSectionId, lane: string): void
}) {
  const { document, transport, traces } = options
  const [effectZoom, setEffectZoom] = createSignal(1)
  const [particleZoom, setParticleZoom] = createSignal(1)
  const [pick, setPick] = createSignal<ParticleTimelinePick | null>(null)

  function events(owner: ParticleTimelineOwner): Record<string, unknown> {
    return { ...object(document.value(timelinePointer(owner))) }
  }
  const markers = (owner: ParticleTimelineOwner) => {
    const picked = pick()
    return Object.entries(events(owner))
      .map(([key, names]) => ({
        id: `${owner}:${key}`,
        time: Number(key),
        label: (Array.isArray(names) ? names : [names]).map(String).join(', '),
        kind: 'event' as const,
        selected: picked?.kind === 'event' && picked.owner === owner && picked.key === key
      }))
      .filter(marker => Number.isFinite(marker.time) && marker.time >= 0)
      .sort((a, b) => a.time - b.time)
  }

  const effectTracks = createMemo<TimelineSurfaceTrack[]>(() => {
    const duration = transport.clock.length()
    const trace = traces.effect()
    const alive = trace ? trace.alive.slice(0, Math.ceil(duration / trace.step) + 1) : []
    return [
      {
        id: 'emitting',
        label: 'Emitting',
        icon: 'radio-tower',
        color: 'primary',
        selectable: true,
        markers: [],
        spans: particleEmitterSpans(document.parsed(), duration).map(span => ({
          ...span,
          color: 'primary'
        }))
      },
      {
        id: 'alive',
        label: 'Alive',
        icon: 'users',
        color: 'info',
        selectable: true,
        markers: [],
        sparkline: normalized(alive),
        sparklineRange: trace
          ? { start: 0, end: Math.max(0, alive.length - 1) * trace.step }
          : undefined
      },
      {
        id: 'emitter',
        label: 'Events',
        icon: 'zap',
        color: 'warning',
        selectable: true,
        markers: markers('emitter')
      }
    ]
  })

  /**
   * Color stops in particle seconds, when the gradient follows the particle's
   * age: as a share of its life, or in seconds.
   */
  const stops = createMemo(() => {
    const tint = object(document.value(TINT_POINTER))
    const life = traces.life()
    if (tint.gradient === undefined || !life) return null
    const rawRange = tint.range
    const range = Number(Array.isArray(rawRange) ? (rawRange[1] ?? rawRange[0]) : (rawRange ?? 1))
    if (!(range > 0)) return null
    const interpolant = String(tint.interpolant ?? '')
    const read = document.read(childPointer(TINT_POINTER, 'interpolant')).value
    const name = /^\s*(?:v|variable)\s*\.\s*(\w+)\s*$/i.exec(interpolant)?.[1]?.toLowerCase()
    const seconds =
      name === particleAge.name || name === particleAge.alias
        ? 1
        : read.kind === 'life' && read.from === 0 && read.to > 0 && !read.curve && !read.vary
          ? life.lifetime / read.to
          : null
    return seconds === null ? null : { range, seconds, list: parseGradientStops(tint, range) }
  })

  const particleTracks = createMemo<TimelineSurfaceTrack[]>(() => {
    const life = traces.life()
    if (!life) return []
    const picked = pick()
    const { points, lifetime } = life
    const lane = (id: string, label: string, icon: string, values: number[]) => ({
      id,
      label,
      icon,
      color: 'primary' as const,
      selectable: true,
      markers: [],
      sparkline: normalized(values),
      sparklineRange: { start: 0, end: points.at(-1)?.age ?? lifetime }
    })
    const tracks: TimelineSurfaceTrack[] = [
      {
        id: 'color',
        label: 'Color',
        icon: 'palette',
        selectable: true,
        spans: points.length
          ? [{ id: 'color', start: 0, end: lifetime, fill: colorFill(points, lifetime) }]
          : [],
        markers: (stops()?.list ?? [])
          .map(stop => ({
            id: `stop:${stop.time}`,
            time: Number(stop.time) * stops()!.seconds,
            label: `Color stop at ${stop.time}`,
            kind: 'keyframe' as const,
            selected: picked?.kind === 'stop' && picked.time === stop.time
          }))
          .filter(marker => marker.time <= lifetime + 1e-4)
      },
      lane(
        'size',
        'Size',
        'scaling',
        points.map(point => Math.max(...point.size))
      ),
      lane(
        'opacity',
        'Opacity',
        'blend',
        points.map(point => point.color[3])
      )
    ]
    const flipbook = flipbookFrames(lifetime)
    if (flipbook) tracks.push(flipbook)
    tracks.push(
      lane(
        'speed',
        'Speed',
        'gauge',
        points.map(point => point.speed)
      ),
      {
        id: 'particle',
        label: 'Events',
        icon: 'zap',
        color: 'warning',
        selectable: true,
        markers: markers('particle')
      }
    )
    return tracks
  })

  /** Which flipbook frame shows when, as one span per frame. */
  function flipbookFrames(lifetime: number): TimelineSurfaceTrack | null {
    const book = object(
      document.value(particleComponentPointer('particle_appearance_billboard', 'uv/flipbook'))
    )
    const count = document.read(
      particleComponentPointer('particle_appearance_billboard', 'uv/flipbook/max_frame')
    ).value
    if (!Object.keys(book).length || count.kind !== 'fixed' || count.value < 1) return null
    const frames = Math.min(64, Math.floor(count.value))
    const rate = Number(book.frames_per_second ?? 8)
    const each = book.stretch_to_lifetime === true ? lifetime / frames : rate > 0 ? 1 / rate : 0
    if (!(each > 0)) return null
    const spans = []
    for (let index = 0; index < 64 && index * each < lifetime - 1e-6; index++) {
      if (index >= frames && book.loop !== true) break
      const last = index === frames - 1 && book.loop !== true
      spans.push({
        id: `frame:${index}`,
        start: index * each,
        end: last ? lifetime : Math.min(lifetime, (index + 1) * each),
        label: String((index % frames) + 1),
        color: 'secondary'
      })
    }
    return { id: 'flipbook', label: 'Flipbook', icon: 'film', selectable: true, markers: [], spans }
  }

  function selectTrack(id: string) {
    options.reveal(LANE_SECTION[id] ?? 'events', id)
  }

  function selectMarker(payload: { markerId: string }) {
    const [kind, ...rest] = payload.markerId.split(':')
    const key = rest.join(':')
    setPick(
      kind === 'stop'
        ? { kind, time: key }
        : { kind: 'event', owner: kind as ParticleTimelineOwner, key }
    )
  }

  const writeStops = (next: readonly ParticleGradientStop[]) =>
    document.edit(
      {
        kind: 'set',
        pointer: childPointer(TINT_POINTER, 'gradient'),
        value: gradientStopsToObject(next)
      },
      TINT_POINTER
    )

  async function addMarker(payload: { trackId: string; time: number }) {
    const { trackId, time } = payload
    if (trackId === 'color') return addStop(time)
    if (trackId !== 'emitter' && trackId !== 'particle') return
    const value = events(trackId)
    // The surface already snapped this time. Rounding again can exceed a fractional lifetime.
    const key = String(time)
    if (Object.keys(value).some(existing => sameTime(existing, key))) return
    // The game rejects a trigger for an event that is not defined, so a first event comes with it.
    let name = document.effect()?.events.find(entry => entry.defined)?.name
    const edits: ParticleEffectEdit[] = []
    if (!name) {
      name = 'event'
      edits.push({ kind: 'set', pointer: childPointer(EVENTS, name), value: { expression: '' } })
    }
    edits.push({ kind: 'set', pointer: childPointer(timelinePointer(trackId), key), value: name })
    if (await document.edit({ kind: 'batch', edits }))
      setPick({ kind: 'event', owner: trackId, key })
  }

  async function addStop(time: number) {
    const current = stops()
    if (!current) return
    const position = Math.min(1, time / current.seconds / current.range)
    const key = gradientKey(position, current.range)
    if (current.list.some(stop => sameTime(stop.time, key))) return
    const next = [...current.list, { time: key, position, color: colorAt(time) }]
    if (await writeStops(next.sort((left, right) => left.position - right.position)))
      setPick({ kind: 'stop', time: key })
  }

  /** The color the particle has at an age, as the file writes colors. */
  function colorAt(time: number): string {
    const points = traces.life()?.points ?? []
    const point = points.find(entry => entry.age >= time) ?? points.at(-1)
    const [red, green, blue, alpha] = point?.color ?? [1, 1, 1, 1]
    return `#${[alpha, red, green, blue].map(hexByte).join('')}`
  }

  async function moveMarker(payload: { markerId: string; to: number }) {
    const [kind, ...rest] = payload.markerId.split(':')
    const from = rest.join(':')
    if (kind === 'stop') {
      const current = stops()
      if (!current) return
      const position = Math.min(1, payload.to / current.seconds / current.range)
      const key = gradientKey(position, current.range)
      if (current.list.some(stop => stop.time !== from && sameTime(stop.time, key))) return
      const next = current.list
        .map(stop => (stop.time === from ? { ...stop, time: key, position } : stop))
        .sort((left, right) => left.position - right.position)
      if (await writeStops(next)) setPick({ kind: 'stop', time: key })
      return
    }
    const owner = kind as ParticleTimelineOwner
    const value = events(owner)
    if (!(from in value)) return
    const to = String(payload.to)
    if (to === from) return
    if (Object.keys(value).some(key => key !== from && sameTime(key, to))) {
      document.setEditError('An event already exists at this time. Move it to an empty time.')
      return
    }
    const names = value[from]
    Reflect.deleteProperty(value, from)
    value[to] = names
    if (await document.write(timelinePointer(owner), value))
      setPick({ kind: 'event', owner, key: to })
  }

  async function removeMarker(payload: { markerId: string }) {
    const [kind, ...rest] = payload.markerId.split(':')
    const key = rest.join(':')
    setPick(null)
    if (kind === 'stop') {
      const list = stops()?.list ?? []
      // A gradient needs two ends to change between.
      if (list.length > 2) await writeStops(list.filter(stop => stop.time !== key))
      return
    }
    await document.remove(childPointer(timelinePointer(kind as ParticleTimelineOwner), key))
  }

  /** The value behind the pick, for the popover's fields. */
  const picked = createMemo(() => {
    const current = pick()
    if (!current) return null
    if (current.kind === 'event') {
      const pointer = childPointer(timelinePointer(current.owner), current.key)
      return document.value(pointer) === undefined
        ? null
        : { ...current, pointer, id: `${current.owner}:${current.key}` }
    }
    const all = stops()
    const stop = all?.list.find(entry => entry.time === current.time)
    if (!all || !stop) return null
    return {
      ...current,
      id: `stop:${stop.time}`,
      color: stop.color,
      share: (Number(stop.time) * all.seconds) / (traces.life()?.lifetime || 1),
      removable: all.list.length > 2
    }
  })

  async function setStopColor(time: string, color: string) {
    const gradient = document.value(childPointer(TINT_POINTER, 'gradient'))
    // The array form has no key to write to; one color in the map form changes alone.
    if (Array.isArray(gradient))
      await writeStops(
        (stops()?.list ?? []).map(stop => (stop.time === time ? { ...stop, color } : stop))
      )
    else await document.write(childPointer(childPointer(TINT_POINTER, 'gradient'), time), color)
  }

  /** Jump to the previous or next event, or the start or end of emission. */
  function navigate(direction: 'previous' | 'next') {
    const times = effectTracks().flatMap(track => [
      ...track.markers.map(marker => marker.time),
      ...(track.spans ?? []).flatMap(span => [span.start, span.end])
    ])
    const next = adjacentTimelineTime(times, transport.clock.at(), direction)
    if (next !== null) void transport.clock.seek(next)
  }

  return {
    effectZoom,
    setEffectZoom,
    particleZoom,
    setParticleZoom,
    effectTracks,
    particleTracks,
    setPick,
    picked,
    navigate,
    selectTrack,
    selectMarker,
    addMarker,
    moveMarker,
    removeMarker,
    setStopColor
  }
}

export type ParticleTimeline = ReturnType<typeof createParticleTimeline>

const hexByte = (value: number) =>
  Math.round(Math.max(0, Math.min(1, value)) * 255)
    .toString(16)
    .padStart(2, '0')
    .toUpperCase()

/** Samples as 0–1 of their largest, thinned to what a lane can show. */
function normalized(values: readonly number[]): number[] {
  const step = Math.max(1, Math.ceil(values.length / 240))
  const samples = values.filter((_, index) => index % step === 0 || index === values.length - 1)
  const top = samples.reduce((best, value) => Math.max(best, value), 0)
  return samples.map(value => (top > 0 ? Math.max(0, value / top) : 0))
}

/** The particle's color from birth to death as a CSS background. */
function colorFill(points: readonly ParticlePathPoint[], lifetime: number): string {
  const step = Math.max(1, Math.floor(points.length / 24))
  const colors = points
    .filter((_, index) => index % step === 0 || index === points.length - 1)
    .map(({ age, color: [red, green, blue, alpha] }) => {
      const rgb = [red, green, blue].map(channel => Math.round(channel * 255)).join(' ')
      return `rgb(${rgb} / ${alpha.toFixed(3)}) ${((age / (lifetime || 1)) * 100).toFixed(1)}%`
    })
  return colors.length > 1 ? `linear-gradient(90deg, ${colors.join(', ')})` : 'transparent'
}
