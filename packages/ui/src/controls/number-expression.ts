import { parseNumber } from './number-text'

/**
 * Evaluates typed arithmetic for studio number fields (`16/2+1`, `-(4*0.5)`, `2^3`).
 * Returns null for anything that is not a finite arithmetic expression; it never evaluates code.
 */
export function evaluateNumberExpression(source: string): number | null {
  const plain = parseNumber(source)
  if (plain !== undefined) return plain
  const text = source
    .trim()
    .replace(/[\d.,'’]+(?:e[+-]?\d+)?/gi, part => String(parseNumber(part) ?? part))
  let index = 0
  const peek = () => text[index]
  const skip = () => {
    while (peek() === ' ') index++
  }
  const number = (): number | null => {
    skip()
    const match = /^(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?/i.exec(text.slice(index))
    if (!match) return null
    index += match[0].length
    return Number(match[0])
  }
  const unary = (): number | null => {
    skip()
    if (peek() === '-') {
      index++
      const value = unary()
      return value === null ? null : -value
    }
    if (peek() === '+') {
      index++
      return unary()
    }
    if (peek() === '(') {
      index++
      const value = sum()
      skip()
      if (value === null || peek() !== ')') return null
      index++
      return value
    }
    return number()
  }
  const power = (): number | null => {
    const base = unary()
    skip()
    if (base === null || peek() !== '^') return base
    index++
    const exponent = power()
    return exponent === null ? null : base ** exponent
  }
  const product = (): number | null => {
    let value = power()
    for (;;) {
      skip()
      const operator = peek()
      if (value === null || (operator !== '*' && operator !== '/' && operator !== '%')) return value
      index++
      const right = power()
      if (right === null) return null
      value = operator === '*' ? value * right : operator === '/' ? value / right : value % right
    }
  }
  const sum = (): number | null => {
    let value = product()
    for (;;) {
      skip()
      const operator = peek()
      if (value === null || (operator !== '+' && operator !== '-')) return value
      index++
      const right = product()
      if (right === null) return null
      value = operator === '+' ? value + right : value - right
    }
  }
  const value = sum()
  skip()
  return value !== null && index === text.length && Number.isFinite(value) ? value : null
}

/** Compact studio formatting: integers stay plain, fractions keep at most `digits` decimals. */
export function formatStudioNumber(value: number, digits = 4): string {
  if (!Number.isFinite(value)) return '0'
  const rounded = Number(value.toFixed(digits))
  return Object.is(rounded, -0) ? '0' : String(rounded)
}
