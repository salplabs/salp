import { describe, expect, it } from 'vite-plus/test'
import {
  convertParticleValue,
  formatParticleValue,
  freeParticleRandomSlots,
  particleValueContext,
  readParticleValue,
  writeParticleValue,
  type ParticleValue
} from './values'

const life = (from: number, to: number, rest = {}) => ({
  kind: 'life',
  from,
  to,
  curve: null,
  vary: null,
  ...rest
})
const read = (source: unknown) => readParticleValue(source)?.value

describe('readParticleValue', () => {
  it.each([
    [2, { kind: 'fixed', value: 2 }],
    [' -0.5 ', { kind: 'fixed', value: -0.5 }],
    ['1/16', { kind: 'fixed', value: 0.0625 }],
    ['Math.Random(1, 2.5)', { kind: 'random', min: 1, max: 2.5, slot: null }],
    ['math.random(2, 2)', { kind: 'random', min: 2, max: 2, slot: null }],
    [
      'math.lerp(2, 2, v.particle_age / v.particle_lifetime)',
      { kind: 'life', from: 2, to: 2, curve: null, vary: null }
    ],
    ['v.particle_random_1 * 0.3 + 0.7', { kind: 'random', min: 0.7, max: 1, slot: 1 }],
    ['0.3-variable.particle_random_3*0.1', { kind: 'random', min: 0.3, max: 0.2, slot: 3 }],
    ['math.lerp(0.2, 1, v.particle_age / v.particle_lifetime)', life(0.2, 1)],
    ['1 - (v.particle_age/v.particle_lifetime)', life(1, 0)],
    ['0.25 + 2 * v.particle_age / v.particle_lifetime * 0.25', life(0.25, 0.75)],
    [
      '(0.5 + 0.5 * v.particle_random_2) * (1 - v.particle_age / v.particle_lifetime)',
      life(1, 0, { vary: { amount: 0.5, slot: 2 } })
    ]
  ])('recognizes %s', (source, expected) => {
    expect(read(source)).toEqual(expected)
  })

  it.each([
    'v.particle_age * 2',
    'math.sin(v.particle_age)',
    'v.unknown',
    'q.life_time',
    'math.random(0, 1) * math.random(0, 1)',
    'math.random(0, 1) + v.particle_random_1',
    'v.particle_random_1 * v.particle_random_1',
    '1 / v.particle_random_1',
    'v.particle_age > 1 ? 0 : 1',
    'v.a = 1; return 2;',
    'math.random(1)',
    // Varies the start but not the end by the same share.
    'v.particle_random_1 + v.particle_age / v.particle_lifetime'
  ])('leaves %s as Molang', source => {
    expect(read(source)).toEqual({ kind: 'molang', source })
  })

  it('does not call a value read at birth a change over life', () => {
    const source = 'v.particle_age / v.particle_lifetime'
    expect(readParticleValue(source, undefined, 'birth')?.value.kind).toBe('molang')
  })

  it('has nothing to say about other JSON', () => {
    expect(readParticleValue(undefined)).toBeNull()
    expect(readParticleValue([1])).toBeNull()
    expect(readParticleValue('')).toBeNull()
  })
})

describe('following variables and curves', () => {
  const context = particleValueContext({
    particle_effect: {
      curves: {
        'variable.fade': {
          type: 'catmull_rom',
          input: 'v.particle_age',
          horizontal_range: 'v.particle_lifetime',
          nodes: [9, 1, 0, 9]
        },
        'variable.by_speed': { input: 'v.speed', nodes: [0, 1] }
      },
      events: { hit: { expression: 'v.touched = 1;' } },
      components: {
        'minecraft:particle_initialization': {
          creation_expression:
            'v.size = math.random(0.1, 0.2); v.twice = 1; v.loop = v.loop; v.touched = 0; v.aged = v.particle_age / v.particle_lifetime;',
          per_update_expression:
            'v.twice = 2; v.flicker = math.random(0, 1); v.shrink = 1 - v.particle_age / v.particle_lifetime;'
        },
        'minecraft:emitter_initialization': {
          creation_expression: 'v.shared = math.random(0, 1); v.count = 4;'
        }
      }
    }
  })
  const follow = (source: string) => readParticleValue(source, context)!

  it('takes nothing set inside a block for a single value', () => {
    const inBlock = particleValueContext({
      particle_effect: {
        components: {
          'minecraft:particle_initialization': {
            creation_expression: 'q.life_time > 1 ? { v.a = 1; v.b = 2; v.c = 3; }; v.after = 4;'
          }
        }
      }
    })
    for (const name of ['a', 'b', 'c'])
      expect(readParticleValue(`v.${name}`, inBlock)?.value.kind).toBe('molang')
    expect(readParticleValue('v.after', inBlock)?.value).toEqual({ kind: 'fixed', value: 4 })
  })

  it.each(['steady', 'instant'])(
    'resolves emitter updates at %s particle creation only when available',
    rate => {
      const ordered = particleValueContext({
        particle_effect: {
          components: {
            [`minecraft:emitter_rate_${rate}`]: {},
            'minecraft:emitter_initialization': { per_update_expression: 'v.x = 4;' },
            'minecraft:particle_initialization': { creation_expression: 'v.y = v.x;' }
          }
        }
      })
      for (const [source, reads] of [
        ['v.x', 'lifetime'],
        ['v.x', 'birth'],
        ['v.y', 'frame']
      ] as const) {
        const value = readParticleValue(source, ordered, reads)!.value
        if (rate === 'instant') expect(value.kind).toBe('molang')
        else expect(convertParticleValue(value, 'life', null, 0.2)).toEqual(life(4, 4))
      }
    }
  )

  it('only follows assignments already made when a script reads a variable', () => {
    const ordered = particleValueContext({
      particle_effect: {
        components: {
          'minecraft:particle_initialization': {
            creation_expression: 'v.a = v.b; v.b = 4; v.c = v.b;',
            per_update_expression: 'v.d = v.rendered;',
            per_render_expression: 'v.rendered = 5;'
          },
          'minecraft:emitter_initialization': { creation_expression: 'v.early = v.b;' }
        }
      }
    })
    expect(readParticleValue('v.c', ordered)?.value).toEqual({ kind: 'fixed', value: 4 })
    for (const name of ['a', 'd', 'early'])
      expect.soft(readParticleValue(`v.${name}`, ordered)?.value.kind).toBe('molang')
  })

  it('reads through a variable set once', () => {
    expect(follow('v.size')).toEqual({
      value: { kind: 'random', min: 0.1, max: 0.2, slot: null },
      via: 'size'
    })
    expect(follow('variable.shrink * 2').value).toEqual(life(2, 0))
    expect(follow('v.count').value).toEqual({ kind: 'fixed', value: 4 })
  })

  it('reads a curve over life, with its varying strength', () => {
    expect(follow('v.fade')).toEqual({
      value: life(1, 0, { curve: 'variable.fade' }),
      via: null
    })
    expect(follow('v.fade * math.lerp(0.8, 1, v.particle_random_1)').value).toEqual(
      life(1, 0, { curve: 'variable.fade', vary: { amount: 0.2, slot: 1 } })
    )
  })

  it.each([
    'v.twice',
    'v.loop',
    'v.touched',
    'v.aged',
    'v.flicker',
    'v.shared',
    'v.by_speed',
    'v.fade * 2'
  ])('leaves %s as Molang', source => {
    expect(follow(source).value.kind).toBe('molang')
  })
})

describe('writeParticleValue', () => {
  it.each<ParticleValue>([
    { kind: 'fixed', value: 2 },
    { kind: 'random', min: 1.2, max: 2.6, slot: null },
    { kind: 'random', min: 2, max: 2, slot: 4 },
    life(0.1, 0.7) as ParticleValue,
    life(0.000001, 0.000001, { vary: { amount: 0.535, slot: 1 } }) as ParticleValue,
    life(0, 0, { vary: { amount: 0.5, slot: 1 } }) as ParticleValue,
    life(2, 2, { vary: { amount: 0.5, slot: 1 } }) as ParticleValue,
    life(1, 0, { vary: { amount: 0.3, slot: 2 } }) as ParticleValue,
    life(0, 1, { vary: { amount: 1, slot: 2 } }) as ParticleValue,
    { kind: 'molang', source: 'q.x' }
  ])('reads back what it writes: %j', value => {
    expect(readParticleValue(writeParticleValue(value))?.value).toEqual(value)
  })

  it('writes the Molang the control promises', () => {
    expect(writeParticleValue({ kind: 'random', min: 1.2, max: 2.6, slot: null })).toBe(
      'math.random(1.2, 2.6)'
    )
  })
})

describe('convertParticleValue', () => {
  it('keeps the numbers it can', () => {
    expect(convertParticleValue({ kind: 'fixed', value: 2 }, 'random')).toEqual({
      kind: 'random',
      min: 2,
      max: 2,
      slot: null
    })
    expect(convertParticleValue({ kind: 'random', min: 1, max: 3, slot: 1 }, 'life')).toEqual(
      life(1, 3)
    )
    expect(convertParticleValue({ kind: 'molang', source: 'q.x' }, 'fixed', null, 5)).toEqual({
      kind: 'fixed',
      value: 5
    })
  })
})

it('formats values for a summary', () => {
  expect(formatParticleValue(readParticleValue('math.random(1, 2)'), 's')).toBe('1–2s')
  expect(formatParticleValue(readParticleValue('q.life_time'))).toBe('from q.life_time')
  expect(formatParticleValue(readParticleValue('q.life_time * 2'))).toBe('by formula')
})

it('finds random slots nothing reads', () => {
  expect(freeParticleRandomSlots('v.particle_random_1 + variable.particle_random_3')).toEqual([
    2, 4
  ])
})

it('keeps compact random names occupied and reads their slot numbers', () => {
  expect(freeParticleRandomSlots('v.ParticleRandom2 + variable.particle_random_4')).toEqual([1, 3])
  expect(read('v.ParticleRandom2')).toEqual({ kind: 'random', min: 0, max: 1, slot: 2 })
  expect(read('v.ParticleAge / v.ParticleLifetime')).toEqual(life(0, 1))
})
