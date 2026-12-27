import { describe, expect, it } from 'vite-plus/test'
import { escapeRegExp, readableName } from './text'

describe('display text', () => {
  it('reads identifiers as words without their namespace', () => {
    expect(readableName('demo:mud_pig')).toBe('Mud Pig')
    expect(readableName('cave.spider-big')).toBe('Cave Spider Big')
    expect(readableName('minecraft:behavior.melee_attack')).toBe('Behavior Melee Attack')
  })

  it('escapes regular expression syntax', () => {
    expect(new RegExp(escapeRegExp('a.b*(c)')).test('a.b*(c)')).toBe(true)
    expect(new RegExp(`^${escapeRegExp('a.b')}$`).test('axb')).toBe(false)
  })
})
