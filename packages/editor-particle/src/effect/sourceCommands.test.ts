import { onTexts } from '@salpland/json-source/testing'
import { describe, expect, it } from 'vite-plus/test'
import * as jsonSource from '@salpland/json-source'
import { editParticleSource } from './sourceCommands'

const { jsoncNodeValue } = onTexts(jsonSource)

const C = '/particle_effect/components/minecraft:'
const source = `{
  // Kept.
  "particle_effect": {
    "events": { "pop": {} },
    "components": {
      "minecraft:emitter_rate_steady": { "spawn_rate": 4, "max_particles": 9 },
      "minecraft:particle_lifetime_events": { "creation_event": "pop" },
      "minecraft:particle_appearance_billboard": { "size": [0.1, 0.1] },
      "minecraft:particle_appearance_tinting": {
        "color": { "gradient": { "0.0": "#ffffff" }, "interpolant": "v.particle_age" }
      },
      "custom:thing": { "a": 1 }
    }
  }
}`

describe('particle source commands', () => {
  it('applies recipe edits in order and keeps the rest of the file', () => {
    const next = editParticleSource(source, [
      { op: 'choose', choice: 'rate', option: 'instant' },
      { op: 'set', pointer: `${C}emitter_rate_instant/num_particles`, value: 12 },
      { op: 'add_setting', setting: 'particle_initial_speed' },
      { op: 'random', pointer: `${C}particle_initial_speed`, min: 1, max: 3 },
      { op: 'random', pointer: `${C}particle_appearance_billboard/size/0`, min: 0.1, max: 0.2 },
      { op: 'over_life', pointer: `${C}particle_appearance_billboard/size/1`, from: 0.2, to: 0 },
      { op: 'rename_event', from: 'pop', to: 'burst' }
    ])
    expect(next).toContain('// Kept.')
    expect(jsoncNodeValue(next, '/particle_effect/components/custom:thing')).toEqual({ a: 1 })
    expect(jsoncNodeValue(next, `${C}emitter_rate_instant`)).toEqual({ num_particles: 12 })
    expect(jsoncNodeValue(next, `${C}particle_motion_dynamic`)).toEqual({})
    expect(jsoncNodeValue(next, `${C}particle_initial_speed`)).toBe('math.random(1, 3)')
    const size = jsoncNodeValue(next, `${C}particle_appearance_billboard/size`) as string[]
    // Read every frame: a stable number per particle, not a new one each time.
    expect(size[0]).toMatch(/particle_random_1/)
    expect(size[1]).toMatch(/particle_lifetime/)
    expect(jsoncNodeValue(next, `${C}particle_lifetime_events/creation_event`)).toBe('burst')
  })

  it('refuses a missing event without rewriting escapes in unrelated triggers', () => {
    const text = source.replace(
      '"creation_event": "pop"',
      String.raw`"timeline": {"0": ["\u0070op"]}`
    )
    expect(() =>
      editParticleSource(text, [{ op: 'rename_event', from: 'missing', to: 'fresh' }])
    ).toThrow(/no event named missing/)
  })

  it.each([
    [{ op: 'choose', choice: 'rate', option: 'sometimes' }, /steady, instant, manual/],
    [{ op: 'add_setting', setting: 'nope' }, /particle_motion_dynamic\/linear_acceleration/],
    [
      { op: 'over_life', pointer: `${C}particle_initial_speed`, from: 1, to: 0 },
      /Read once, at birth/
    ],
    [
      { op: 'random', pointer: `${C}particle_motion_collision/collision_radius`, min: 0, max: 1 },
      /plain number/
    ],
    [{ op: 'rename_event', from: 'other', to: 'pop' }, /already exists/],
    [{ op: 'rename_event', from: 'other', to: ' pop ' }, /already exists/],
    [{ op: 'set', pointer: `${C}particle_kill_plane/0`, value: 1 }, /set the whole list first/],
    [{ op: 'rename_event', from: 'other', to: ' ' }, /name is empty/],
    [
      { op: 'set', pointer: `${C}particle_appearance_tinting/color/0`, value: 1 },
      /set the whole list first/
    ],
    [{ op: 'rename_event', from: 'other', to: 'new' }, /no event named other/],
    [
      { op: 'random', pointer: `${C}particle_initial_spin/rotation/0`, min: 0, max: 1 },
      /set the whole list first/
    ]
  ] as const)('refuses %o with a reason', (command, reason) => {
    expect(() => editParticleSource(source, [command])).toThrow(reason)
  })
})
