import { parseBedrockHexColor } from './bedrockHexColor'
import { type ParticleColor } from './config'
import type { ParticleState } from './arena'
import type { CachedExpression } from './particleEvaluation'

/**
 * A tint resolved once per configuration into flat RGBA stops. A plain color
 * is a single stop.
 */
export type ResolvedColor = {
  /** RGBA per stop; components read from `channels` instead hold their fallback. */
  readonly stops: Float64Array
  /** Expressions for components that are not constant, indexed like `stops`. */
  readonly channels: ReadonlyArray<CachedExpression | undefined> | null
  /** Interpolant of each stop in ascending order; null spaces the stops evenly over 0–1. */
  readonly inputs: Float64Array | null
  /** Absent for a plain color. */
  readonly interpolant?: CachedExpression
  /** Whether the interpolant is limited to 0–1 before it selects a stop. */
  readonly clampInterpolant: boolean
}

const clamp01 = (value: number) => Math.max(0, Math.min(1, value))

/** Resolve hex strings, component arrays, and gradients. Anything else is white. */
export function resolveParticleColor(
  value: ParticleColor,
  compile: (expression: string | number) => CachedExpression
): ResolvedColor {
  let colors: unknown[] = [value]
  let inputs: Float64Array | null = null
  let interpolant: CachedExpression | undefined
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const gradient = value.gradient
    if (Array.isArray(gradient)) colors = gradient
    else if (gradient && typeof gradient === 'object') {
      const entries = Object.entries(gradient)
        .map(([key, color]) => ({ input: Number(key), color: color as unknown }))
        .filter(entry => Number.isFinite(entry.input))
        .sort((left, right) => left.input - right.input)
      colors = entries.map(entry => entry.color)
      inputs = Float64Array.from(entries, entry => entry.input)
    } else colors = []
    if (colors.length > 0) interpolant = compile(value.interpolant ?? 0)
    else colors = [undefined]
  }

  const stops = new Float64Array(colors.length * 4).fill(1)
  const channels: Array<CachedExpression | undefined> = new Array(stops.length).fill(undefined)
  let dynamic = false
  for (let stop = 0; stop < colors.length; stop++) {
    const color = colors[stop]
    if (typeof color === 'string') {
      const parsed = parseBedrockHexColor(color)
      if (parsed) stops.set(parsed, stop * 4)
    } else if (Array.isArray(color)) {
      for (let component = 0; component < Math.min(4, color.length); component++) {
        const entry: unknown = color[component]
        if (typeof entry !== 'string' && typeof entry !== 'number') continue
        const expression = compile(entry)
        const constant = expression.literal ?? expression.staticValue
        if (constant !== undefined) stops[stop * 4 + component] = clamp01(constant)
        else {
          channels[stop * 4 + component] = expression
          dynamic = true
        }
      }
    }
  }
  return {
    stops,
    channels: dynamic ? channels : null,
    inputs,
    interpolant,
    // Gradients written with expressions may use inputs outside 0–1.
    clampInterpolant: !inputs || colors.every(isPlainColor)
  }
}

function isPlainColor(color: unknown): boolean {
  return (
    typeof color === 'string' ||
    (Array.isArray(color) && color.every(entry => Number.isFinite(entry)))
  )
}

/** Evaluates compiled expressions for one particle. */
type ParticleEvaluator = {
  evaluateCompiledParticle(particle: ParticleState, expression: CachedExpression): number
}

/** Write the particle's RGBA tint to `target` at `offset`. */
export function writeParticleColor(
  host: ParticleEvaluator,
  particle: ParticleState,
  color: ResolvedColor,
  target: Float64Array,
  offset: number
) {
  const { inputs, interpolant } = color
  const last = color.stops.length / 4 - 1
  let low = 0
  let high = 0
  let factor = 0
  if (interpolant) {
    let input = host.evaluateCompiledParticle(particle, interpolant)
    if (color.clampInterpolant) input = clamp01(input)
    if (!inputs) {
      const amount = input * last
      low = Math.floor(amount)
      high = Math.min(last, low + 1)
      factor = amount - low
    } else if (input >= inputs[last]!) low = high = last
    else if (input > inputs[0]!) {
      high = 1
      while (input > inputs[high]!) high++
      low = high - 1
      factor = (input - inputs[low]!) / Math.max(1e-8, inputs[high]! - inputs[low]!)
    }
  }
  writeStop(host, particle, color, low, target, offset)
  if (high === low) return
  writeStop(host, particle, color, high, upperStop, 0)
  for (let component = 0; component < 4; component++) {
    const value = target[offset + component]!
    target[offset + component] = value + (upperStop[component]! - value) * factor
  }
}

const upperStop = new Float64Array(4)

function writeStop(
  host: ParticleEvaluator,
  particle: ParticleState,
  color: ResolvedColor,
  stop: number,
  target: Float64Array,
  offset: number
) {
  const { stops, channels } = color
  const start = stop * 4
  for (let component = 0; component < 4; component++) {
    const expression = channels?.[start + component]
    target[offset + component] = expression
      ? clamp01(host.evaluateCompiledParticle(particle, expression))
      : stops[start + component]!
  }
}
