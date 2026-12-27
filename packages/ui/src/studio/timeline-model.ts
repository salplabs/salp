export type TimelineMarker = {
  id: string
  time: number
  label?: string
  kind?: 'event' | 'keyframe' | 'overview'
  shape?: 'diamond' | 'square' | 'triangle' | 'circle'
  /** A tone (`primary`, `info`, `success`, `warning`, `danger`, `secondary`, `neutral`) or any CSS color. */
  color?: string
  selected?: boolean
  disabled?: boolean
  /** Markers sharing this identity preview a retimed aggregate together. */
  previewGroup?: string
}
/** A stretch of time drawn behind a track's markers, such as an emitter's active window. */
export type TimelineSpan = {
  id: string
  start: number
  end: number
  label?: string
  /** A tone (see `TimelineMarker.color`) or any CSS color. */
  color?: string
  /** CSS background drawn instead of the tone, such as a color gradient. */
  fill?: string
  /** Faint spans mark a possible range, such as the longest a random lifetime can last. */
  faint?: boolean
}
export type TimelineTrack = {
  id: string
  label: string
  icon?: string
  markers: TimelineMarker[]
  spans?: TimelineSpan[]
  /** Values in 0–1 sampled evenly over `sparklineRange` (or the whole timeline), drawn as a line. */
  sparkline?: readonly number[]
  sparklineRange?: { start: number; end: number }
  color?: 'primary' | 'info' | 'success' | 'warning' | 'secondary'
  group?: string
  selected?: boolean
  selectable?: boolean
}
export type TimelineGroup = { id: string; label: string; expanded: boolean; count?: number }
export type TimelineMarkerSelection = {
  trackId: string
  markerId: string
  element: HTMLElement | null
}
export type TimelineMarkerMove = { trackId: string; markerId: string; from: number; to: number }

const TONES: Record<string, string> = {
  primary: 'var(--salp-accent)',
  info: 'var(--salp-info)',
  success: 'var(--salp-success)',
  warning: 'var(--salp-warning)',
  danger: 'var(--salp-danger)',
  secondary: 'var(--salp-secondary)',
  neutral: 'var(--salp-text-muted)'
}
/** Resolves a semantic tone to its theme variable; other values are used as CSS colors. */
export function timelineToneColor(color: string | undefined): string {
  return color ? (TONES[color] ?? color) : 'var(--salp-text-muted)'
}
export function clampTimelineTime(time: number, duration: number): number {
  const value = Number.isFinite(time) ? time : 0
  if (!Number.isFinite(duration) || duration <= 0) return Math.max(0, value)
  return Math.min(duration, Math.max(0, value))
}
/** Converts a pointer position to a time, rounded to centiseconds or snapped to `snap` seconds. */
export function timelineTimeFromClientX(
  clientX: number,
  rect: { left: number; width: number },
  duration: number,
  snap?: number
): number {
  if (!Number.isFinite(rect.width) || rect.width <= 0) return 0
  const ratio = Math.min(1, Math.max(0, (clientX - rect.left) / rect.width))
  const time = clampTimelineTime(ratio * Math.max(0, duration), duration)
  return snapTimelineTime(time, snap, duration)
}
export function snapTimelineTime(
  time: number,
  snap: number | undefined,
  duration = Infinity
): number {
  const step = snap && snap > 0 ? snap : 0.01
  return clampTimelineTime(Math.round(Math.round(time / step) * step * 1e4) / 1e4, duration)
}
/** Human-friendly ruler steps (1/2/5 × 10ⁿ) with roughly `count` intervals. */
export function timelineRulerTicks(duration: number, count = 4): number[] {
  const safeDuration = Math.max(0, Number.isFinite(duration) ? duration : 0)
  if (safeDuration <= 0) return [0]
  const rawStep = safeDuration / Math.max(1, count)
  const magnitude = 10 ** Math.floor(Math.log10(rawStep))
  const normalized = rawStep / magnitude
  const step = (normalized <= 1 ? 1 : normalized <= 2 ? 2 : normalized <= 5 ? 5 : 10) * magnitude
  const ticks: number[] = []
  for (let time = 0; time <= safeDuration + step * 0.01; time += step)
    ticks.push(Math.min(safeDuration, Math.round(time * 100) / 100))
  if (ticks.at(-1) !== safeDuration) ticks.push(safeDuration)
  return [...new Set(ticks)]
}
export function adjacentTimelineTime(
  times: readonly number[],
  focus: number,
  direction: 'previous' | 'next'
): number | null {
  const sorted = [...new Set(times.filter(Number.isFinite))].sort((a, b) => a - b)
  if (!sorted.length) return null
  return direction === 'previous'
    ? ([...sorted].reverse().find(time => time < focus - 1e-6) ?? sorted.at(-1)!)
    : (sorted.find(time => time > focus + 1e-6) ?? sorted[0]!)
}
export function formatTimelineTime(time: number, digits = 2): string {
  return `${(Number.isFinite(time) ? Math.max(0, time) : 0).toFixed(digits)}s`
}
/** SVG points for 0–1 samples spread over a 100×100 box, with 1 at the top. */
export function sparklinePoints(samples: readonly number[]): string {
  if (!samples.length) return ''
  const last = Math.max(1, samples.length - 1)
  return samples
    .map((value, index) => {
      const y = 100 - Math.min(1, Math.max(0, Number.isFinite(value) ? value : 0)) * 100
      return `${Math.round((index / last) * 1000) / 10},${Math.round(y * 10) / 10}`
    })
    .join(' ')
}
