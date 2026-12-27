/**
 * Evaluate a numeric field entry such as `8`, `-2.5`, `16/2 + 1` or `1,5`.
 *
 * Only arithmetic is supported (`+ - * / %`, parentheses, unary signs), so a
 * field can never execute code. A lone comma is accepted as a decimal
 * separator for locales that type `1,5`. Returns null for anything else.
 */
export function evaluateNumberExpression(input: string): number | null {
  let source = input.trim()
  if (!source) return null
  if (!source.includes('.') && /^[^,]*,[^,]*$/.test(source)) source = source.replace(',', '.')
  let position = 0

  const skipWhitespace = () => {
    while (position < source.length && /\s/.test(source[position]!)) position++
  }

  const parseNumber = (): number | null => {
    skipWhitespace()
    const match = /^(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?/i.exec(source.slice(position))
    if (!match) return null
    position += match[0].length
    return Number(match[0])
  }

  const parseFactor = (): number | null => {
    skipWhitespace()
    const char = source[position]
    if (char === '+' || char === '-') {
      position++
      const value = parseFactor()
      return value === null ? null : char === '-' ? -value : value
    }
    if (char === '(') {
      position++
      const value = parseSum()
      skipWhitespace()
      if (value === null || source[position] !== ')') return null
      position++
      return value
    }
    return parseNumber()
  }

  const parseProduct = (): number | null => {
    let value = parseFactor()
    while (value !== null) {
      skipWhitespace()
      const operator = source[position]
      if (operator !== '*' && operator !== '/' && operator !== '%') break
      position++
      const right = parseFactor()
      if (right === null) return null
      value = operator === '*' ? value * right : operator === '/' ? value / right : value % right
    }
    return value
  }

  const parseSum = (): number | null => {
    let value = parseProduct()
    while (value !== null) {
      skipWhitespace()
      const operator = source[position]
      if (operator !== '+' && operator !== '-') break
      position++
      const right = parseProduct()
      if (right === null) return null
      value = operator === '+' ? value + right : value - right
    }
    return value
  }

  const result = parseSum()
  skipWhitespace()
  if (result === null || position !== source.length || !Number.isFinite(result)) return null
  return result
}

/** Format a model value for display without float noise (`0.30000000000000004` → `0.3`). */
export function formatModelNumber(value: number, maxDecimals = 4): string {
  if (!Number.isFinite(value)) return '0'
  const rounded = Number(value.toFixed(maxDecimals))
  return Object.is(rounded, -0) ? '0' : String(rounded)
}
