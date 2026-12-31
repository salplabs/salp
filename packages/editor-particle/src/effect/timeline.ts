import { normalizeMolangExpressions } from '@salplabs/molang/json'
import { readParticleValue } from './values'

type ParticleTimelineSpan = {
  id: string
  start: number
  end: number
  label: string
}

type Json = Record<string, unknown>
const object = (value: unknown): Json =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as Json) : {}

/** Smallest and largest seconds a value can take, when it is literal or a range. */
function bounds(authored: unknown): [number, number] | null {
  const value = readParticleValue(authored)?.value
  if (value?.kind === 'fixed') return [value.value, value.value]
  if (value?.kind === 'random')
    return [Math.min(value.min, value.max), Math.max(value.min, value.max)]
  return null
}

const seconds = (value: number) => `${Number(value.toFixed(2))}s`

/** When the emitter is active across the shown `duration`; the gaps are its rest. */
export function particleEmitterSpans(source: unknown, duration: number): ParticleTimelineSpan[] {
  const effect = object(object(normalizeMolangExpressions(source)).particle_effect)
  const components = object(effect.components)
  const component = (name: string) => object(components[`minecraft:${name}`])
  const has = (name: string) => `minecraft:${name}` in components
  const end = Math.max(0, duration)

  const emitter: ParticleTimelineSpan[] = []
  if (has('emitter_lifetime_looping')) {
    const body = component('emitter_lifetime_looping')
    const active = bounds(body.active_time ?? 10)?.[1] ?? null
    const sleep = bounds(body.sleep_time ?? 0)?.[1] ?? 0
    if (active !== null && active > 0 && sleep > 0) {
      // Cap the cycles so a tiny active time cannot flood the lane.
      for (let start = 0, cycle = 0; start < end && cycle < 64; cycle++) {
        emitter.push({
          id: `active:${cycle}`,
          start,
          end: Math.min(end, start + active),
          label: cycle ? '' : seconds(active)
        })
        start += active + sleep
      }
    } else
      // Without sleep a looping emitter never pauses: one span over the whole lane.
      emitter.push({
        id: 'active:0',
        start: 0,
        end,
        label: active !== null && active > 0 ? `Loops every ${seconds(active)}` : 'Active'
      })
  } else if (has('emitter_lifetime_once')) {
    const active = bounds(component('emitter_lifetime_once').active_time ?? 10)?.[1]
    emitter.push({
      id: 'active:0',
      start: 0,
      end: Math.min(end, active ?? end),
      label: active === undefined ? 'Active' : `Once ${seconds(active)}`
    })
  } else if (has('emitter_lifetime_expression'))
    emitter.push({ id: 'active:0', start: 0, end, label: 'While its condition holds' })

  return emitter
}
