import { onTexts } from '@salplabs/json-source/testing'
import * as jsonSource from '@salplabs/json-source'
import { describe, expect, it } from 'vite-plus/test'
import * as effectEdits from './effectEdits'
import { particleField } from './fields'
import { particleRandomSlot, particleValueEdit } from './valueEdits'
import { particleValueContext, readParticleValue, type ParticleValue } from './values'

const { jsoncNodeValue } = onTexts(jsonSource)
const { applyParticleEffectEdit } = onTexts(effectEdits)

const at = (path: string) => `/particle_effect/components/minecraft:${path}`
const SIZE = at('particle_appearance_billboard/size/0')
const DRAG = at('particle_motion_dynamic/linear_drag_coefficient')

const document = (drag: string) => `{
  "particle_effect": {
    "curves": {
      "variable.fade": { "input": "v.particle_age / v.particle_lifetime", "nodes": [1, 0.5, 0] } // keep
    },
    "components": {
      "minecraft:particle_initialization": { "creation_expression": "v.size = math.random(0.1, 0.2);" },
      "minecraft:particle_motion_dynamic": { "linear_drag_coefficient": "${drag}" },
      "minecraft:particle_appearance_billboard": { "size": ["v.size", "v.fade"] }
    }
  }
}`

function edit(text: string, pointer: string, change: (value: any) => ParticleValue) {
  const source = jsoncNodeValue(text, '') as Record<string, unknown>
  const field = particleField(pointer)
  const read = readParticleValue(jsoncNodeValue(text, pointer), particleValueContext(source))
  return applyParticleEffectEdit(
    text,
    particleValueEdit(source, pointer, field, read, change(read!.value))
  )!
}

describe('particleValueEdit', () => {
  it('moves a value read through a variable into the field, without a flicker', () => {
    const next = edit(document('v.particle_random_1'), SIZE, value => ({ ...value, max: 0.3 }))
    expect(jsoncNodeValue(next, SIZE)).toBe('math.lerp(0.1, 0.3, v.particle_random_2)')
  })

  it('changes the ends of a curve only this field reads', () => {
    const next = edit(document('0'), at('particle_appearance_billboard/size/1'), value => ({
      ...value,
      to: 0.2
    }))
    expect(next).toBe(document('0').replace('[1, 0.5, 0]', '[1, 0.5, 0.2]'))
  })

  it('copies a curve other fields read', () => {
    const next = edit(document('v.fade'), DRAG, value => ({ ...value, from: 3 }))
    expect(jsoncNodeValue(next, '/particle_effect/curves')).toEqual({
      'variable.fade': { input: 'v.particle_age / v.particle_lifetime', nodes: [1, 0.5, 0] },
      'variable.fade_2': { input: 'v.particle_age / v.particle_lifetime', nodes: [3, 0.5, 0] }
    })
    expect(jsoncNodeValue(next, DRAG)).toBe('variable.fade_2')
  })

  it('changes the side of an end key that the curve reaches', () => {
    const text = document('0').replace(
      '"nodes": [1, 0.5, 0]',
      `"type": "bezier_chain", "nodes": {
        "0.0": { "left_value": 9, "right_value": 1 },
        "1.0": { "left_value": 0, "right_value": 9 }
      }`
    )
    const next = edit(text, at('particle_appearance_billboard/size/1'), value => ({
      ...value,
      from: 2,
      to: 0.2
    }))
    expect(jsoncNodeValue(next, '/particle_effect/curves/variable.fade/nodes')).toEqual({
      '0.0': { left_value: 9, right_value: 2 },
      '1.0': { left_value: 0.2, right_value: 9 }
    })
  })
})

it('gives a new per-frame range an unused random and says when none is left', () => {
  const field = particleField(DRAG)
  const source = jsoncNodeValue(document('v.particle_random_1'), '') as Record<string, unknown>
  expect(particleRandomSlot(source, field)).toEqual({ slot: 2, shared: false })
  const full = { all: [1, 2, 3, 4].map(slot => `v.particle_random_${slot}`) }
  expect(particleRandomSlot(full, field)).toEqual({ slot: 1, shared: true })
  expect(particleRandomSlot(full, particleField(at('particle_initial_speed')))).toEqual({
    slot: null,
    shared: false
  })
})
