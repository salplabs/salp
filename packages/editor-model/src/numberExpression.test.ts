import { describe, expect, it } from 'vite-plus/test'
import { evaluateNumberExpression, formatModelNumber } from './numberExpression'

describe('evaluateNumberExpression', () => {
  it('parses plain numbers and signs', () => {
    expect(evaluateNumberExpression('8')).toBe(8)
    expect(evaluateNumberExpression(' -2.5 ')).toBe(-2.5)
    expect(evaluateNumberExpression('+.5')).toBe(0.5)
    expect(evaluateNumberExpression('1e2')).toBe(100)
  })

  it('evaluates arithmetic with precedence and parentheses', () => {
    expect(evaluateNumberExpression('16/2 + 1')).toBe(9)
    expect(evaluateNumberExpression('2 * (3 + 1)')).toBe(8)
    expect(evaluateNumberExpression('-(4 - 6) * 2')).toBe(4)
    expect(evaluateNumberExpression('7 % 4')).toBe(3)
  })

  it('accepts a comma decimal separator', () => {
    expect(evaluateNumberExpression('1,5')).toBe(1.5)
    expect(evaluateNumberExpression('1,5,2')).toBeNull()
  })

  it('rejects anything that is not arithmetic', () => {
    expect(evaluateNumberExpression('')).toBeNull()
    expect(evaluateNumberExpression('abc')).toBeNull()
    expect(evaluateNumberExpression('1 +')).toBeNull()
    expect(evaluateNumberExpression('(1')).toBeNull()
    expect(evaluateNumberExpression('1/0')).toBeNull()
    expect(evaluateNumberExpression('alert(1)')).toBeNull()
  })
})

describe('formatModelNumber', () => {
  it('trims float noise and negative zero', () => {
    expect(formatModelNumber(0.1 + 0.2)).toBe('0.3')
    expect(formatModelNumber(-0)).toBe('0')
    expect(formatModelNumber(-0.00001)).toBe('0')
    expect(formatModelNumber(12)).toBe('12')
  })
})
