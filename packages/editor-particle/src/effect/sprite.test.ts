import { onTexts } from '@salpland/json-source/testing'
import * as jsonSource from '@salpland/json-source'
import { describe, expect, it } from 'vite-plus/test'
import * as effectEdits from './effectEdits'
import { readParticleUvMode } from './sprite'
import { particleEmitterSpans } from './timeline'

const { jsoncNodeValue } = onTexts(jsonSource)
const { applyParticleEffectEdit } = onTexts(effectEdits)

const LAYOUT = { frameSize: 8, frameCount: 8, framesPerSecond: 12 }
const SOURCE = `{
  "format_version": "1.10.0",
  "particle_effect": {
    "description": { "identifier": "salp:test", "basic_render_parameters": { "material": "particles_blend" } },
    // Keep this event.
    "events": { "pop": { "expression": "v.x = 1;" } },
    "components": {
      "minecraft:particle_appearance_billboard": { "size": [0.2, 0.2], "facing_camera_mode": "rotate_xyz" }
    }
  }
}`
const parse = (source: string) => jsoncNodeValue(source, '') as any

describe('sprites and UV modes', () => {
  it('points the effect at an animated sprite without touching size or material', () => {
    const next = applyParticleEffectEdit(SOURCE, {
      kind: 'sprite',
      texture: 'textures/particle/test_smoke',
      mode: 'animated',
      layout: LAYOUT
    })!
    const effect = parse(next).particle_effect
    const billboard = effect.components['minecraft:particle_appearance_billboard']
    expect(billboard.size).toEqual([0.2, 0.2])
    expect(billboard.uv).toMatchObject({
      texture_width: 64,
      texture_height: 8,
      flipbook: { size_UV: [8, 8], step_UV: [8, 0], max_frame: 8, frames_per_second: 12 }
    })
    expect(effect.description.basic_render_parameters).toEqual({
      material: 'particles_blend',
      texture: 'textures/particle/test_smoke'
    })
    expect(readParticleUvMode(parse(next))).toBe('animated')
  })

  it('switches UV modes and back to the full texture', () => {
    const animated = applyParticleEffectEdit(SOURCE, { kind: 'uvMode', mode: 'animated' })!
    expect(readParticleUvMode(parse(animated))).toBe('animated')
    const fixed = applyParticleEffectEdit(animated, { kind: 'uvMode', mode: 'static' })!
    expect(readParticleUvMode(parse(fixed))).toBe('static')
    const full = applyParticleEffectEdit(fixed, { kind: 'uvMode', mode: 'full' })!
    expect(readParticleUvMode(parse(full))).toBe('full')
  })

  it("keeps the triggers of the effect's events when applying a template", () => {
    const triggered = SOURCE.replace(
      '"components": {',
      '"components": {\n      "minecraft:particle_lifetime_events": { "expiration_event": "pop" },\n      "minecraft:particle_motion_collision": { "events": [{ "event": "pop" }] },'
    )
    const next = applyParticleEffectEdit(triggered, {
      kind: 'template',
      template: {
        material: 'particles_alpha',
        components: {
          'minecraft:emitter_rate_instant': { num_particles: 12 },
          'minecraft:particle_motion_collision': { collision_radius: 0.1 }
        }
      },
      texture: 'textures/particle/test_ball',
      mode: 'static',
      layout: LAYOUT
    })!
    const components = parse(next).particle_effect.components
    expect(components['minecraft:particle_lifetime_events']).toEqual({ expiration_event: 'pop' })
    expect(components['minecraft:particle_motion_collision']).toEqual({
      collision_radius: 0.1,
      events: [{ event: 'pop' }]
    })
  })

  it('replaces components from a template but keeps identity, events and comments', () => {
    const next = applyParticleEffectEdit(SOURCE, {
      kind: 'template',
      template: {
        material: 'particles_alpha',
        components: { 'minecraft:emitter_rate_instant': { num_particles: 12 } },
        curves: { 'variable.fade': { type: 'linear', input: 'v.particle_age', nodes: [1, 0] } }
      },
      texture: 'textures/particle/test_ball',
      mode: 'static',
      layout: LAYOUT
    })!
    expect(next).toContain('// Keep this event.')
    const effect = parse(next).particle_effect
    expect(effect.description.identifier).toBe('salp:test')
    expect(Object.keys(effect.components)).toEqual([
      'minecraft:emitter_rate_instant',
      'minecraft:particle_appearance_billboard'
    ])
    expect(effect.curves['variable.fade'].nodes).toEqual([1, 0])
    expect(effect.description.basic_render_parameters.material).toBe('particles_alpha')
  })
})

describe('particleEmitterSpans', () => {
  const effect = (components: Record<string, unknown>) => ({ particle_effect: { components } })

  it('repeats active windows for a looping emitter with sleep', () => {
    const spans = particleEmitterSpans(
      effect({ 'minecraft:emitter_lifetime_looping': { active_time: 1, sleep_time: 0.5 } }),
      4
    )
    expect(spans.map(span => [span.start, span.end])).toEqual([
      [0, 1],
      [1.5, 2.5],
      [3, 4]
    ])
  })

  it('covers the whole lane for a looping emitter without sleep', () => {
    expect(
      particleEmitterSpans(effect({ 'minecraft:emitter_lifetime_looping': { active_time: 1 } }), 10)
    ).toEqual([{ id: 'active:0', start: 0, end: 10, label: 'Loops every 1s' }])
  })

  it('ends a one-shot emitter', () => {
    expect(
      particleEmitterSpans(effect({ 'minecraft:emitter_lifetime_once': { active_time: 2 } }), 3)
    ).toEqual([{ id: 'active:0', start: 0, end: 2, label: 'Once 2s' }])
  })
})
