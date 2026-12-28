/** Letters, digits, `_`, `$` and everything beyond ASCII. */
const wordChars = new Uint8Array(128)
for (const char of 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_$')
  wordChars[char.charCodeAt(0)] = 1

export const isWordChar = (char: number): boolean => char >= 128 || wordChars[char] === 1
export const isDigit = (char: number): boolean => char >= 48 && char <= 57
export const isSpace = (char: number): boolean => char === 32 || char === 9

export function endOfWord(text: string, at: number): number {
  while (at < text.length && isWordChar(text.charCodeAt(at))) at++
  return at
}

export function endOfSpace(text: string, at: number): number {
  while (at < text.length && isSpace(text.charCodeAt(at))) at++
  return at
}

/** The end of a number that starts at `at`, with its fraction, exponent and suffix. */
export function endOfNumber(text: string, at: number): number {
  let end = endOfWord(text, at)
  if (text.charCodeAt(end) === 46 && isDigit(text.charCodeAt(end + 1)))
    end = endOfWord(text, end + 1)
  const isExponent = (text.charCodeAt(end - 1) | 32) === 101 && text.charCodeAt(at + 1) !== 120
  const sign = text.charCodeAt(end)
  if (isExponent && (sign === 43 || sign === 45) && isDigit(text.charCodeAt(end + 1)))
    end = endOfWord(text, end + 1)
  return end
}
