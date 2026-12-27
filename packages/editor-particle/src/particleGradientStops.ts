export type ParticleGradientStop = {
  time: string
  position: number
  color: unknown
}

function clamp01(value: number): number {
  return Math.max(0, Math.min(1, value))
}

export function gradientKey(position: number, range: number): string {
  return String(Number((clamp01(position) * range).toFixed(4)))
}

/** Normalize object or evenly spaced array gradients into editable stops. */
export function parseGradientStops(
  record: Record<string, unknown>,
  range: number
): ParticleGradientStop[] {
  const safeRange = Number.isFinite(range) && range > 0 ? range : 1
  const gradient = record.gradient
  if (Array.isArray(gradient)) {
    if (!gradient.length) return []
    return gradient.map((color, index) => {
      const position = gradient.length === 1 ? 0 : index / (gradient.length - 1)
      return {
        time: gradientKey(position, safeRange),
        position,
        color
      }
    })
  }
  if (gradient && typeof gradient === 'object') {
    return Object.entries(gradient as Record<string, unknown>)
      .flatMap(([time, color]) => {
        const numeric = Number(time)
        if (!Number.isFinite(numeric)) return []
        return [
          {
            time,
            position: clamp01(numeric / safeRange),
            color
          }
        ]
      })
      .sort((left, right) => Number(left.time) - Number(right.time))
  }
  return []
}

/** Always write the object form so stop positions stay editable. */
export function gradientStopsToObject(
  stops: readonly ParticleGradientStop[]
): Record<string, unknown> {
  const next: Record<string, unknown> = {}
  for (const stop of stops) {
    if (Object.prototype.hasOwnProperty.call(next, stop.time)) continue
    next[stop.time] = stop.color
  }
  return next
}
