import { describe, expect, it } from 'vitest'
import { isDirectionalBlock, orientBlock } from './blockFacing'

const block = (name: string, states: Record<string, unknown> = {}) => ({
  name,
  states,
  version: 18168865
})

describe('block facing', () => {
  it('orients jigsaws and facing_direction blocks, leaving others alone', () => {
    expect(isDirectionalBlock(block('minecraft:jigsaw'))).toBe(true)
    expect(
      isDirectionalBlock(block('minecraft:observer', { 'minecraft:facing_direction': 0 }))
    ).toBe(true)
    expect(isDirectionalBlock(block('minecraft:stone'))).toBe(false)
    expect(orientBlock(block('minecraft:jigsaw', { rotation: 0 }), 'east').states).toEqual({
      rotation: 0,
      facing_direction: 5
    })
    expect(
      orientBlock(block('minecraft:observer', { 'minecraft:facing_direction': 0 }), 'up').states
    ).toEqual({ 'minecraft:facing_direction': 1 })
    const stone = block('minecraft:stone')
    expect(orientBlock(stone, 'north')).toBe(stone)
  })
})
