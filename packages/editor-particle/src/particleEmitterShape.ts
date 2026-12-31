import type { ParticleConfig, ParticleExpression } from '@salplabs/particle-renderer/core'

type Vec3 = [number, number, number]

/**
 * Numeric outline of the active emitter shape in Bedrock blocks. Expressions
 * that cannot be evaluated statically fall back to their Bedrock default and
 * mark the outline approximate so the viewport can draw it dashed.
 */
export type ParticleEmitterShapeOutline = {
  kind: ParticleConfig['shape']
  offset: Vec3
  radius: number
  halfDimensions: Vec3
  planeNormal: Vec3
  surfaceOnly: boolean
  /** Unit direction for `direction` emitters; null for inwards/outwards. */
  direction: Vec3 | null
  approximate: boolean
}

type ParticleExpressionEvaluator = (expression: ParticleExpression) => number | null

function normalize(vector: Vec3, fallback: Vec3): Vec3 {
  const length = Math.hypot(...vector)
  if (!Number.isFinite(length) || length < 1e-6) return fallback
  return [vector[0] / length, vector[1] / length, vector[2] / length]
}

export function particleEmitterShapeOutline(
  config: Pick<
    ParticleConfig,
    | 'shape'
    | 'shapeOffset'
    | 'shapeRadius'
    | 'shapeHalfDimensions'
    | 'shapePlaneNormal'
    | 'shapeSurfaceOnly'
    | 'direction'
    | 'directionVector'
  >,
  evaluate: ParticleExpressionEvaluator
): ParticleEmitterShapeOutline {
  let approximate = false
  const number = (expression: ParticleExpression, fallback: number) => {
    const value = evaluate(expression)
    if (value === null || !Number.isFinite(value)) {
      approximate = true
      return fallback
    }
    return value
  }
  const vector = (values: readonly ParticleExpression[], fallback: Vec3): Vec3 =>
    [0, 1, 2].map(index => number(values[index] ?? fallback[index]!, fallback[index]!)) as Vec3
  const direction =
    config.direction === 'direction'
      ? normalize(vector(config.directionVector, [0, 1, 0]), [0, 1, 0])
      : null
  return {
    kind: config.shape,
    offset: vector(config.shapeOffset, [0, 0, 0]),
    radius: Math.abs(number(config.shapeRadius, 1)),
    halfDimensions: vector(config.shapeHalfDimensions, [0.5, 0.5, 0.5]).map(Math.abs) as Vec3,
    planeNormal: normalize(vector(config.shapePlaneNormal, [0, 1, 0]), [0, 1, 0]),
    surfaceOnly: config.shapeSurfaceOnly,
    direction,
    approximate
  }
}
