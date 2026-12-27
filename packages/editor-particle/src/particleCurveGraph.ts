export const PARTICLE_CURVE_GRAPH_TOP = 8
export const PARTICLE_CURVE_GRAPH_BOTTOM = 92
const PARTICLE_CURVE_GRAPH_AXIS_EXTENT = 1

/**
 * Returns a symmetric value extent so the graph always has a stable zero line.
 * Keeping the extent symmetric is important for curves that cross zero: a
 * positive-only curve should not move the zero axis to the bottom of the graph.
 */
export function particleCurveGraphExtent(values: readonly number[]): number {
  let extent = 1
  for (const value of values) {
    if (Number.isFinite(value)) extent = Math.max(extent, Math.abs(value))
  }
  return extent
}

export function particleCurveGraphY(
  value: number,
  extent: number,
  top = PARTICLE_CURVE_GRAPH_TOP,
  bottom = PARTICLE_CURVE_GRAPH_BOTTOM
): number {
  const safeExtent = Math.max(1, Number.isFinite(extent) ? Math.abs(extent) : 1)
  const safeValue = Number.isFinite(value) ? Math.max(-safeExtent, Math.min(safeExtent, value)) : 0
  const normalized = (safeValue + safeExtent) / (safeExtent * 2)
  return bottom - normalized * (bottom - top)
}

export function particleCurveGraphValueFromNormalized(normalized: number, extent: number): number {
  const safeExtent = Math.max(1, Number.isFinite(extent) ? Math.abs(extent) : 1)
  const safeNormalized = Math.max(0, Math.min(1, Number.isFinite(normalized) ? normalized : 0.5))
  return (safeNormalized * 2 - 1) * safeExtent
}

/** Position of a normalized guide; unlike curve values this never auto-scales. */
export function particleCurveGraphAxisY(value: number): number {
  return particleCurveGraphY(value, PARTICLE_CURVE_GRAPH_AXIS_EXTENT)
}

const PARTICLE_CURVE_HANDLE_DT = 0.12

/** Map a bezier-chain slope handle into graph coordinates.
 * Handle time is allowed slightly outside [0, 1] so endpoints keep a usable
 * non-zero dt for slope editing.
 */
export function particleCurveHandlePoint(
  time: number,
  value: number,
  slope: number,
  side: 'left' | 'right',
  extent: number,
  handleDt = PARTICLE_CURVE_HANDLE_DT
): { x: number; y: number; time: number; value: number } {
  const signedDt = side === 'left' ? -handleDt : handleDt
  const handleTime = time + signedDt
  const handleValue = value + slope * signedDt
  return {
    time: handleTime,
    value: handleValue,
    x: Math.max(-4, Math.min(104, handleTime * 100)),
    y: particleCurveGraphY(handleValue, extent)
  }
}

/** Recover a slope from a dragged handle position. */
export function particleCurveSlopeFromHandle(
  time: number,
  value: number,
  handleTime: number,
  handleValue: number
): number {
  let dt = handleTime - time
  if (Math.abs(dt) < 1e-4) {
    dt = handleTime <= time ? -PARTICLE_CURVE_HANDLE_DT : PARTICLE_CURVE_HANDLE_DT
  }
  return (handleValue - value) / dt
}
