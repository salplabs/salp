import { onTexts } from '@salpland/json-source/testing'
import * as jsonSource from '@salpland/json-source'
import { describe, expect, it } from 'vite-plus/test'
import templates from '../../../../crates/bedrock/bedrock_data/studio/particle/templates.json'
import { type ParticleEffectEdit } from './effectEdits'
import * as effectEdits from './effectEdits'
import { readParticleEffect } from './effectModel'

const { jsoncNodeValue } = onTexts(jsonSource)
const { applyParticleEffectEdit } = onTexts(effectEdits)

const SOURCE = `{
  "format_version": "1.10.0",
  // Ember burst for the forge.
  "particle_effect": {
    "description": {
      "identifier": "salp:embers",
      "basic_render_parameters": { "material": "particles_alpha", "texture": "textures/particle/particles" }
    },
    "curves": {
      "variable.fade": { "type": "linear", "input": "v.particle_age", "nodes": [1, 0] }
    },
    "events": {
      "pop": { "particle_effect": { "effect": "salp:spark", "type": "emitter" } },
      "hiss": { "sequence": [{ "sound_effect": { "event_name": "fire.hiss" } }, { "expression": "v.x = 1;" }] }
    },
    "components": {
      "minecraft:emitter_rate_steady": { "spawn_rate": "math.random(20, 40)", "max_particles": 100 },
      "minecraft:emitter_lifetime_looping": { "active_time": 2, "sleep_time": 0.5 },
      // Keep the sphere close to the forge.
      "minecraft:emitter_shape_sphere": { "radius": 0.4, "surface_only": true, "direction": "outwards" },
      "minecraft:particle_lifetime_expression": { "max_lifetime": "math.random(1, 1.5)" },
      "minecraft:particle_lifetime_events": { "expiration_event": "pop", "timeline": { "0.5": ["hiss"] } },
      "minecraft:particle_initial_speed": 2,
      "minecraft:particle_motion_dynamic": { "linear_drag_coefficient": 0.6 },
      "minecraft:particle_appearance_billboard": { "size": ["v.fade", "v.fade"], "facing_camera_mode": "rotate_xyz" },
      "minecraft:particle_motion_collision": { "coefficient_of_restitution": 0.3, "events": [{ "event": "pop", "min_speed": 1 }] },
      "salp:custom_thing": { "kept": true }
    }
  }
}`

const parse = (source: string) => jsoncNodeValue(source, '')
const apply = (source: string, edit: ParticleEffectEdit) => {
  const next = applyParticleEffectEdit(source, edit)
  expect(next).not.toBeNull()
  return next!
}
const sectionOf = (source: string, id: string) =>
  readParticleEffect(parse(source)).sections.find(section => section.id === id)!
const choicesOf = (source: string) => readParticleEffect(parse(source)).choices

describe('readParticleEffect', () => {
  const effect = readParticleEffect(parse(SOURCE))

  it('describes each section in one line', () => {
    expect(
      Object.fromEntries(effect.sections.map(section => [section.id, section.summary]))
    ).toEqual({
      emit: '20–40/s, 2s on, 0.5s off',
      shape: 'Hollow sphere, radius 0.4, outwards',
      motion: 'Speed 2/s, slows down',
      look: 'Size from v.fade',
      color: 'Sprite colors',
      collision: 'Bounce 0.3',
      end: 'After 1–1.5s',
      events: '3 triggers'
    })
    expect(effect.choices).toEqual({ rate: 'steady', duration: 'looping', shape: 'sphere' })
  })

  it('reads the steady rate after the emitter update and the initial burst before it', () => {
    const summary = (rate: string, key: string) =>
      sectionOf(
        JSON.stringify({
          particle_effect: {
            components: {
              'minecraft:emitter_initialization': { per_update_expression: 'v.rate = 4;' },
              [`minecraft:emitter_rate_${rate}`]: { [key]: 'v.rate' }
            }
          }
        }),
        'emit'
      ).summary
    expect(summary('instant', 'num_particles')).toBe('Burst sized from v.rate')
    expect(summary('steady', 'spawn_rate')).toBe('4/s')
  })

  it('reads lifetime before particle creation and speed afterwards', () => {
    const text = JSON.stringify({
      particle_effect: {
        components: {
          'minecraft:particle_initialization': { creation_expression: 'v.b = 4;' },
          'minecraft:particle_lifetime_expression': { max_lifetime: 'v.b' },
          'minecraft:particle_initial_speed': 'v.b'
        }
      }
    })
    expect(sectionOf(text, 'motion').summary).toBe('Speed 4/s')
    expect(sectionOf(text, 'end').summary).toBe('Lifetime from v.b')
  })

  it('reads events, triggers and chains', () => {
    expect(effect.chains).toEqual(['salp:spark'])
    expect(effect.events.map(event => event.name)).toEqual(['hiss', 'pop'])
    expect(effect.events[0]!.actions).toEqual([
      { kind: 'sound', sound: 'fire.hiss' },
      { kind: 'expression', expression: 'v.x = 1;' }
    ])
    expect(effect.events[0]!.triggers).toEqual([{ owner: 'particle', when: 'timeline', at: 0.5 }])
    expect(effect.events[1]!.triggers).toEqual([
      { owner: 'particle', when: 'expiration', at: null },
      { owner: 'particle', when: 'collision', at: 1 }
    ])
  })

  it('preserves unknown components and reads curves', () => {
    expect(effect.unknownComponents).toEqual(['salp:custom_thing'])
    expect(effect.curves).toEqual([
      { key: 'variable.fade', name: 'fade', type: 'linear', input: 'v.particle_age', nodeCount: 2 }
    ])
  })

  it('reports events referenced without a definition', () => {
    const next = apply(SOURCE, {
      kind: 'set',
      pointer: '/particle_effect/components/minecraft:emitter_lifetime_events',
      value: { creation_event: 'missing' }
    })
    expect(readParticleEffect(parse(next)).events.find(e => e.name === 'missing')?.defined).toBe(
      false
    )
  })
})

describe('applyParticleEffectEdit', () => {
  it('switches a variant in place, keeping shared keys and comments', () => {
    const next = apply(SOURCE, { kind: 'choice', choice: 'shape', option: 'box' })
    expect(next).toContain('// Keep the sphere close to the forge.')
    const box = parse(next) as any
    expect(box.particle_effect.components['minecraft:emitter_shape_box']).toEqual({
      surface_only: true,
      direction: 'outwards',
      half_dimensions: [0.5, 0.5, 0.5]
    })
    expect(box.particle_effect.components['minecraft:emitter_shape_sphere']).toBeUndefined()
    // The renamed component stays where it was.
    expect(next.indexOf('emitter_shape_box')).toBeLessThan(
      next.indexOf('particle_lifetime_expression')
    )
    expect(apply(next, { kind: 'choice', choice: 'shape', option: 'box' })).toBe(next)
  })

  it('drops a direction from the center when the shape becomes a point', () => {
    const next = apply(SOURCE, { kind: 'choice', choice: 'shape', option: 'point' })
    expect(
      jsoncNodeValue(next, '/particle_effect/components/minecraft:emitter_shape_point')
    ).toEqual({})
  })

  it('gives a custom shape a direction that its fields can show', () => {
    const next = apply(SOURCE, { kind: 'choice', choice: 'shape', option: 'custom' })
    expect(
      jsoncNodeValue(next, '/particle_effect/components/minecraft:emitter_shape_custom')
    ).toEqual({ offset: [0, 0, 0], direction: [0, 1, 0] })
  })

  it('switches rates and drops keys the new rate lacks', () => {
    const next = apply(SOURCE, { kind: 'choice', choice: 'rate', option: 'instant' })
    expect(
      (parse(next) as any).particle_effect.components['minecraft:emitter_rate_instant']
    ).toEqual({ num_particles: 20 })
    expect(sectionOf(next, 'emit').summary).toBe('Burst of 20, 2s on, 0.5s off')
  })

  it('adds and removes one setting, and the component once it is empty', () => {
    const spin = apply(SOURCE, {
      kind: 'addSetting',
      setting: 'particle_initial_spin/rotation_rate'
    })
    expect(sectionOf(spin, 'motion').present).toBe(true)
    expect(
      jsoncNodeValue(spin, '/particle_effect/components/minecraft:particle_initial_spin')
    ).toEqual({ rotation_rate: 0 })
    const without = apply(spin, {
      kind: 'removeSetting',
      setting: 'particle_initial_spin/rotation_rate'
    })
    expect(without).not.toContain('particle_initial_spin')
  })

  it('keeps physics when its last setting goes, because start speed needs it', () => {
    const next = apply(SOURCE, {
      kind: 'removeSetting',
      setting: 'particle_motion_dynamic/linear_drag_coefficient'
    })
    expect(next).toContain('particle_motion_dynamic')
    const bare = apply('{ "particle_effect": { "components": {} } }', {
      kind: 'addSetting',
      setting: 'particle_initial_speed'
    })
    expect(bare).toContain('particle_motion_dynamic')
  })

  it('writes recognised values and keeps versioned Molang wrappers', () => {
    const pointer = '/particle_effect/components/minecraft:particle_initial_speed'
    const next = apply(SOURCE, {
      kind: 'value',
      pointer,
      value: { kind: 'random', min: 1, max: 3, slot: null }
    })
    expect(jsoncNodeValue(next, pointer)).toBe('math.random(1, 3)')
    const versioned = apply(SOURCE, {
      kind: 'set',
      pointer,
      value: { expression: 'q.x', version: 12 }
    })
    const edited = apply(versioned, { kind: 'value', pointer, value: { kind: 'fixed', value: 4 } })
    expect(jsoncNodeValue(edited, pointer)).toEqual({ expression: '4', version: 12 })
  })

  it('renames an event and every trigger that uses it', () => {
    const next = apply(SOURCE, { kind: 'renameEvent', from: 'pop', to: 'burst' })
    const effect = readParticleEffect(parse(next))
    expect(effect.events.map(event => event.name)).toEqual(['burst', 'hiss'])
    expect(effect.events[0]!.triggers).toHaveLength(2)
    expect(effect.events[0]!.defined).toBe(true)
  })

  it('creates missing parents for new values', () => {
    const next = apply('{ "particle_effect": {} }', {
      kind: 'choice',
      choice: 'shape',
      option: 'disc'
    })
    expect(sectionOf(next, 'shape').summary).toBe('Disc, radius 0.5, outwards')
  })

  it('writes a new value whole, in its own order, and leaves the rest as it is written', () => {
    const source = `{
  "particle_effect": {
    "curves": {
      "variable.a": { "input": "v.x", "nodes": { "0.0": 1, "1.0": 2.50 } } // The curve.
    }
  }
}`
    const nodes = '/particle_effect/curves/variable.a/nodes'
    const next = apply(source, {
      kind: 'batch',
      edits: [
        { kind: 'set', pointer: nodes, value: { '0.0': 1, '0.5': 3, '1.0': 2.5 } },
        { kind: 'set', pointer: `${nodes}/0.5`, value: 4 }
      ]
    })
    expect(Object.entries(jsoncNodeValue(next, nodes) as object)).toEqual([
      ['0.0', 1],
      ['0.5', 4],
      ['1.0', 2.5]
    ])
    expect(next).toContain('// The curve.')
    const one = apply(source, { kind: 'set', pointer: `${nodes}/0.0`, value: 7 })
    expect(one).toBe(source.replace('"0.0": 1', '"0.0": 7'))
  })

  it('lets the edits of a batch build on each other without changing their values', () => {
    const value = { type: 'linear', nodes: [1, 2] }
    const next = apply('{ "particle_effect": {} }', {
      kind: 'batch',
      edits: [
        { kind: 'set', pointer: '/particle_effect/curves/variable.a', value },
        { kind: 'set', pointer: '/particle_effect/curves/variable.a/nodes/1', value: 5 }
      ]
    })
    expect(jsoncNodeValue(next, '/particle_effect/curves/variable.a/nodes')).toEqual([1, 5])
    expect(value.nodes).toEqual([1, 2])
  })

  it('applies batches atomically', () => {
    expect(
      applyParticleEffectEdit(SOURCE, {
        kind: 'batch',
        edits: [
          { kind: 'choice', choice: 'rate', option: 'manual' },
          { kind: 'choice', choice: 'rate', option: 'nonsense' }
        ]
      })
    ).toBeNull()
  })
})

describe('templates', () => {
  for (const template of templates.templates) {
    it(`${template.value} reads and survives every switch`, () => {
      const source = JSON.stringify(
        {
          format_version: '1.10.0',
          particle_effect: {
            description: { identifier: `salp:${template.value}` },
            components: template.components
          }
        },
        null,
        2
      )
      const effect = readParticleEffect(JSON.parse(source))
      expect(effect.unknownComponents).toEqual([])
      for (const section of effect.sections) expect(section.summary, section.id).not.toBe('')
      for (const [choice, option] of [
        ['rate', 'steady'],
        ['duration', 'looping'],
        ['shape', 'point']
      ] as const) {
        const original = effect.choices[choice]!
        const switched = apply(source, { kind: 'choice', choice, option })
        const restored = apply(switched, { kind: 'choice', choice, option: original })
        expect(choicesOf(restored)[choice]).toBe(original)
      }
    })
  }
})

describe('event summaries', () => {
  it('counts triggers, not component keys, and keeps a zero distance', () => {
    const source = {
      particle_effect: {
        components: {
          'minecraft:emitter_lifetime_events': {
            timeline: { '0': 'a', '1': 'b', '2': ['c', 'd'] },
            looping_travel_distance_events: [{ distance: 0, effects: ['e'] }]
          }
        }
      }
    }
    const effect = readParticleEffect(source)
    expect(effect.sections.find(section => section.id === 'events')!.summary).toBe('5 triggers')
    expect(effect.events.find(event => event.name === 'e')!.triggers).toEqual([
      { owner: 'emitter', when: 'loopingDistance', at: 0 }
    ])
  })
})
