// The Bedrock/viewer axis flips are involutions, so the same helpers map preview deltas back.
import { bedrockToViewerPosition, bedrockToViewerRotation } from '@salplabs/model-viewer/core'

const MODEL_TRANSFORM_EPSILON = 1e-5

/** Convert a Three.js preview translation delta into authored Bedrock axes. */
export function previewToModelPositionDelta(
  delta: [number, number, number]
): [number, number, number] {
  return bedrockToViewerPosition(delta)
}

/** Convert a Three.js preview Euler delta (degrees) into authored Bedrock axes. */
export function previewToModelRotationDelta(
  delta: [number, number, number]
): [number, number, number] {
  return bedrockToViewerRotation(delta)
}

/** Round to the nearest multiple of `step`, without float noise. */
export function snapToStep(value: number, step = 1): number {
  if (!(step > 0)) return value
  return Number((Math.round(value / step) * step).toFixed(6))
}

/** Snap a translated coordinate only when that axis actually moved. */
export function snapMovedModelValue(
  value: number,
  enabled: boolean,
  movement: number,
  step = 1
): number {
  return enabled && Math.abs(movement) > MODEL_TRANSFORM_EPSILON ? snapToStep(value, step) : value
}

type ScreenAxis = { axis: 0 | 1 | 2; sign: 1 | -1 }

/**
 * World axis (viewer space) best aligned with the camera's screen-right and
 * screen-up directions, for arrow-key nudging relative to the current view.
 */
export function screenAlignedAxes(quaternion: readonly [number, number, number, number]): {
  right: ScreenAxis
  up: ScreenAxis
} {
  const [x, y, z, w] = quaternion
  // Rotate the camera-local basis vectors (1,0,0) and (0,1,0) by the quaternion.
  const right: [number, number, number] = [
    1 - 2 * (y * y + z * z),
    2 * (x * y + w * z),
    2 * (x * z - w * y)
  ]
  const up: [number, number, number] = [
    2 * (x * y - w * z),
    1 - 2 * (x * x + z * z),
    2 * (y * z + w * x)
  ]
  const dominant = (vector: [number, number, number], exclude?: number): ScreenAxis => {
    let best = 0
    for (let axis = 1; axis < 3; axis++) {
      if (axis === exclude) continue
      if (best === exclude || Math.abs(vector[axis]!) > Math.abs(vector[best]!)) best = axis
    }
    return { axis: best as 0 | 1 | 2, sign: vector[best]! < 0 ? -1 : 1 }
  }
  const rightAxis = dominant(right)
  return { right: rightAxis, up: dominant(up, rightAxis.axis) }
}
