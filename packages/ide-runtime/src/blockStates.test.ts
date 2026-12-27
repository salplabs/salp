import { describe, expect, it } from 'vite-plus/test'
import {
  facingCode,
  FACING_DIRECTIONS,
  isOrientedStateValue,
  transformBlockStates
} from './blockStates'

describe('block states', () => {
  it('reads facing codes in Bedrock order', () => {
    expect(FACING_DIRECTIONS).toEqual(['down', 'up', 'north', 'south', 'west', 'east'])
    expect(facingCode('east')).toBe(5)
  })

  it('applies the Rust table to every oriented state and keeps the rest', () => {
    expect(
      transformBlockStates(
        'minecraft:oak_stairs',
        { weirdo_direction: 0, upside_down_bit: true },
        'rotate'
      )
    ).toEqual({ weirdo_direction: 2, upside_down_bit: true })
    expect(transformBlockStates('minecraft:log', { pillar_axis: 'x' }, 'rotate')).toEqual({
      pillar_axis: 'z'
    })
    expect(
      transformBlockStates('minecraft:standing_sign', { ground_sign_direction: 1 }, 'mirrorX')
    ).toEqual({ ground_sign_direction: 15 })
    expect(
      transformBlockStates(
        'minecraft:observer',
        { 'minecraft:facing_direction': 'north', 'minecraft:cardinal_direction': 'west' },
        'mirrorZ'
      )
    ).toEqual({ 'minecraft:facing_direction': 'south', 'minecraft:cardinal_direction': 'west' })
    expect(transformBlockStates('minecraft:bed', { direction: 0 }, 'rotate')).toEqual({
      direction: 1
    })
  })

  it('turns only vertical jigsaws by their rotation, reading states as authored', () => {
    expect(
      transformBlockStates('minecraft:jigsaw', { facing_direction: 1, rotation: 3 }, 'rotate')
    ).toEqual({ facing_direction: 1, rotation: 0 })
    expect(
      transformBlockStates('minecraft:jigsaw', { facing_direction: 2, rotation: 3 }, 'rotate')
    ).toEqual({ facing_direction: 5, rotation: 3 })
  })

  it('knows which state values it can transform', () => {
    expect(isOrientedStateValue('minecraft:facing_direction', 4)).toBe(true)
    expect(isOrientedStateValue('facing_direction', 6)).toBe(false)
    expect(isOrientedStateValue('wood_type', 'oak')).toBe(false)
  })
})
