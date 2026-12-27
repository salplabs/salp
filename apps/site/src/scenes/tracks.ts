import { clamp, ease, mix } from './progress'
import type { Tracks } from './schema'

/** A track's value at a step, easing from key to key and holding both ends. */
export function valueAt(track: Tracks['turn'], at: number): number {
  const next = track.findIndex(key => key.at > at)
  if (next < 0) return track.at(-1)!.value
  const to = track[next]!
  const from = track[next - 1] ?? to
  return from === to
    ? to.value
    : mix(from.value, to.value, ease(clamp((at - from.at) / (to.at - from.at))))
}

export function poseAt(tracks: Tracks, at: number) {
  return {
    built: valueAt(tracks.built, at),
    painted: valueAt(tracks.painted, at),
    alive: tracks.alive ? valueAt(tracks.alive, at) : 0,
    time: tracks.time && valueAt(tracks.time, at),
    lit: tracks.lit ? valueAt(tracks.lit, at) : 0,
    turn: valueAt(tracks.turn, at),
    tilt: valueAt(tracks.tilt, at),
    zoom: tracks.zoom ? valueAt(tracks.zoom, at) : 1
  }
}
