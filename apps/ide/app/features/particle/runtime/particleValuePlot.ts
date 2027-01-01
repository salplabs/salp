import { particleCurveName } from '@salplabs/editor-particle'
import { Molang } from '@salplabs/molang'
import {
  particleAge,
  particleLifetime,
  emitterLifetime,
  emitterAge,
  particleBuiltins,
  readParticleCurveShape,
  sampleParticleCurve
} from '@salplabs/particle-renderer/core'

type Json = Record<string, unknown>
const object = (value: unknown): Json =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as Json) : {}

const SAMPLES = 33

/**
 * A formula's result over one particle's life, for the small plot beside it.
 * Randoms sit in the middle of their range so the shape stays still. `null`
 * when the formula cannot run outside the game.
 */
export function plotParticleExpression(
  source: Json | null,
  expression: string,
  values: {
    variables: Record<string, number>
    queries: Record<string, number>
    lifetime: number
  }
): number[] | null {
  const effect = object(source?.particle_effect)
  const component = (name: string) => object(object(effect.components)[`minecraft:${name}`])
  const variable: Record<string, number> = { ...values.variables }
  for (const slot of particleBuiltins) {
    const initial =
      slot === particleLifetime
        ? values.lifetime
        : slot === emitterLifetime
          ? 1
          : slot === particleAge || slot === emitterAge
            ? 0
            : 0.5
    variable[slot.name] = variable[slot.alias] = initial
  }
  const molang = new Molang({ variable, query: { ...values.queries } }, { useCache: true })
  // One fixed middle value instead of a new random at every sample.
  const calm = (text: string) =>
    text.replace(/math\.random\s*\(([^(),]+),([^(),]+)\)/gi, 'math.lerp($1, $2, 0.5)')
  const number = (value: unknown) => {
    if (typeof value === 'number') return value
    const result = molang.execute(calm(String(value)))
    return typeof result === 'number' ? result : Number(result)
  }
  const run = (name: string, key: string) => {
    const script = component(name)[key]
    if (typeof script === 'string' && script.trim()) molang.execute(calm(script))
  }
  try {
    run('emitter_initialization', 'creation_expression')
    run('emitter_initialization', 'per_update_expression')
    run('particle_initialization', 'creation_expression')
    const points: number[] = []
    for (let index = 0; index < SAMPLES; index++) {
      variable[particleAge.name] = variable[particleAge.alias] =
        (index / (SAMPLES - 1)) * values.lifetime
      for (const [key, raw] of Object.entries(object(effect.curves))) {
        const shape = readParticleCurveShape(raw)
        const curve = object(raw)
        if (!shape) continue
        const range = Math.max(1e-6, number(curve.horizontal_range ?? 1))
        const input = number(curve.input ?? `variable.${particleAge.name}`)
        const at = curve.type === 'bezier_chain' ? input : input / range
        variable[particleCurveName(key).toLowerCase()] = sampleParticleCurve(
          shape,
          Math.max(0, Math.min(1, at))
        )
      }
      run('particle_initialization', 'per_update_expression')
      run('particle_initialization', 'per_render_expression')
      const result = number(expression)
      if (!Number.isFinite(result)) return null
      points.push(result)
    }
    return points
  } catch {
    return null
  }
}
