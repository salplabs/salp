type DecimalMark = '.' | ','
let decimalMark: { language: string; mark: DecimalMark } | undefined
/** The decimal mark of the browser's language. Kept, as asking for it takes longer than a key. */
export function readDecimalMark(): DecimalMark {
  const { language } = navigator
  if (decimalMark?.language !== language) {
    const parts = new Intl.NumberFormat(language, { numberingSystem: 'latn' }).formatToParts(0.5)
    const isComma = parts.some(part => part.type === 'decimal' && part.value === ',')
    decimalMark = { language, mark: isComma ? ',' : '.' }
  }
  return decimalMark!.mark
}
/**
 * Numbers in groups, by the decimal mark of their language: 1,000,000.5 or 1.000.000,5, and with
 * spaces or apostrophes in both, but one of them per number. India also has groups of two. No number
 * in groups starts with a zero, so 0,125 is a fraction everywhere.
 */
const GROUPED: Record<DecimalMark, RegExp> = {
  '.': /^[+-]?[1-9]\d{0,2}([,\s'’])(\d{2,3}\1)*\d{3}(\.\d*)?(e[+-]?\d+)?$/i,
  ',': /^[+-]?[1-9]\d{0,2}([.\s'’])(\d{2,3}\1)*\d{3}(,\d*)?(e[+-]?\d+)?$/i
}
/** A thousand and more in one language and a fraction in another, like 1.125. */
const AMBIGUOUS = /^[+-]?[1-9]\d{0,2}\.\d{3}(e[+-]?\d+)?$/i

/**
 * The number that somebody typed, null for nothing, and undefined while it isn't one yet, like a lone
 * minus sign. A comma and a point both start a fraction, except where the browser's language would
 * write the text with groups. There a lone point is refused if it could be either, as a wrong guess
 * would be a thousand times off.
 */
export function parseNumber(text: string): number | null | undefined {
  const typed = text.normalize('NFKC').trim()
  if (!typed) return null
  const mark = readDecimalMark()
  if (mark === ',' && AMBIGUOUS.test(typed)) return undefined
  const ungrouped = GROUPED[mark].test(typed)
    ? typed.replace(mark === '.' ? /[,\s'’]/g : /[.\s'’]/g, '')
    : typed
  const value = Number(ungrouped.replace(',', '.'))
  return Number.isFinite(value) ? value : undefined
}
