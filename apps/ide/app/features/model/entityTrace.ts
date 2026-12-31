/**
 * The Play dock's trace: recorded entity frames laid out as lanes, one per
 * animation controller (its states as segments) and one per numeric variable
 * that changed (a line), over the recorded window.
 */
import type { TraceFrame } from '@salplabs/model-viewer/core'

type StateSegment = { state: string; start: number; end: number }
type ControllerLane = { id: string; segments: StateSegment[] }
type VariableLane = { name: string; min: number; max: number; points: [number, number][] }
type TraceLayout = {
  start: number
  end: number
  controllers: ControllerLane[]
  variables: VariableLane[]
}

/** At most this many variable lanes, the ones that changed the most first. */
const VARIABLE_LANES = 4

export function traceLayout(frames: readonly TraceFrame[]): TraceLayout | null {
  if (frames.length < 2) return null
  const start = frames[0]!.time
  const end = frames.at(-1)!.time
  const controllers = new Map<string, StateSegment[]>()
  for (const frame of frames)
    for (const [id, state] of Object.entries(frame.states)) {
      let segments = controllers.get(id)
      if (!segments) controllers.set(id, (segments = []))
      const last = segments.at(-1)
      if (last && last.state === state) last.end = frame.time
      else {
        if (last) last.end = frame.time
        segments.push({ state, start: frame.time, end: frame.time })
      }
    }
  const series = new Map<string, [number, number][]>()
  for (const frame of frames)
    for (const [name, value] of Object.entries(frame.variables)) {
      let points = series.get(name)
      if (!points) series.set(name, (points = []))
      points.push([frame.time, value])
    }
  const variables = [...series]
    .map(([name, points]) => {
      const values = points.map(([, value]) => value)
      return { name, min: Math.min(...values), max: Math.max(...values), points }
    })
    .filter(lane => lane.max > lane.min)
    .sort((left, right) => right.max - right.min - (left.max - left.min))
    .slice(0, VARIABLE_LANES)
  return {
    start,
    end,
    controllers: [...controllers].map(([id, segments]) => ({ id, segments })),
    variables
  }
}

/** The recorded frame nearest `time`. */
export function frameAt(frames: readonly TraceFrame[], time: number): TraceFrame | null {
  let best: TraceFrame | null = null
  for (const frame of frames)
    if (!best || Math.abs(frame.time - time) < Math.abs(best.time - time)) best = frame
  return best
}

/** A stable colour for a state name, distinct between neighbouring names. */
export function stateHue(state: string): number {
  let hash = 0
  for (const character of state) hash = (hash * 31 + character.charCodeAt(0)) | 0
  return Math.abs(hash) % 360
}
