import { afterEach, describe, expect, it, vi } from 'vitest'
import { Molang } from '@salplabs/molang'
import { createParticleMolangValidation } from './particleMolangValidation'

function originalError(value: unknown): string | null {
  if (typeof value === 'number') return null
  if (typeof value !== 'string' || !value.trim()) return 'Enter a Molang expression.'
  try {
    new Molang({}).compile(value)
    return null
  } catch (cause) {
    return cause instanceof Error ? cause.message : 'Invalid Molang expression.'
  }
}

afterEach(() => vi.restoreAllMocks())

describe('particle Molang validation results', () => {
  it('preserves compiler errors and accepts the same default-environment expressions', () => {
    const validator = createParticleMolangValidation()
    const values: unknown[] = [
      0,
      NaN,
      Infinity,
      null,
      false,
      {},
      '',
      '  ',
      '1 +',
      '1 = 2',
      'v.a = 2; return v.a;',
      'query.unknown(1)',
      'math.sin(90)',
      'math.random(0, 1)',
      'v.nested.value = math.clamp(q.anim_time, 0, 1);',
      'loop(4, { v.x = v.x + 1; });',
      'for_each(v.item, v.array, { v.x = v.item; });',
      'v.array[-1] = 1;',
      '1 + 2 * 3',
      "'😀'",
      'MaTh.SIN(90)',
      'v.x = @',
      'return q.anim_time;'
    ]
    for (const value of values) {
      const expected = originalError(value)
      expect(validator.error(value)).toBe(expected)
      expect(validator.error(value)).toBe(expected)
    }
    expect(validator.error('1 = 2')).toBe('Expression is not assignable')
  })

  it('reuses successes and errors without retaining compiled environments', () => {
    const compile = vi.spyOn(Molang.prototype, 'compile')
    const validator = createParticleMolangValidation()
    for (let repeat = 0; repeat < 3; repeat++) {
      expect(validator.error('v.x = math.sin(q.anim_time);')).toBeNull()
      expect(validator.error('v.x =')).toBeTruthy()
    }
    expect(compile).toHaveBeenCalledTimes(2)
    validator.clear()
    validator.error('v.x = math.sin(q.anim_time);')
    validator.error('v.x =')
    expect(compile).toHaveBeenCalledTimes(4)
  })

  it('bounds many short results and evicts old source keys', () => {
    const compile = vi.spyOn(Molang.prototype, 'compile')
    const validator = createParticleMolangValidation()
    for (let index = 0; index < 300; index++) validator.error(`v.x = ${index};`)
    compile.mockClear()
    validator.error('v.x = 299;')
    expect(compile).not.toHaveBeenCalled()
    validator.error('v.x = 0;')
    expect(compile).toHaveBeenCalledTimes(1)
  })

  it('bounds retained source bytes separately and skips oversized expressions', () => {
    const compile = vi.spyOn(Molang.prototype, 'compile')
    const validator = createParticleMolangValidation()
    const first = 'v.first = 1;' + ' '.repeat(20_000)
    const second = 'v.second = 2;' + ' '.repeat(20_000)
    validator.error(first)
    validator.error(second)
    compile.mockClear()
    validator.error(second)
    expect(compile).not.toHaveBeenCalled()
    validator.error(first)
    expect(compile).toHaveBeenCalledTimes(1)
    const oversized = 'v.large = 1;' + ' '.repeat(40_000)
    validator.error(oversized)
    validator.error(oversized)
    expect(compile).toHaveBeenCalledTimes(3)
  })

  it('keeps the legacy fallback for non-Error failures and empty error messages', () => {
    const compile = vi
      .spyOn(Molang.prototype, 'compile')
      .mockImplementationOnce(() => {
        throw 'failure'
      })
      .mockImplementationOnce(() => {
        throw new Error('')
      })
    const validator = createParticleMolangValidation()
    expect(validator.error('v.failure')).toBe('Invalid Molang expression.')
    expect(validator.error('v.failure')).toBe('Invalid Molang expression.')
    expect(validator.error('v.empty')).toBe('')
    expect(validator.error('v.empty')).toBe('')
    expect(compile).toHaveBeenCalledTimes(2)
  })
})
