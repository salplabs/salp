import { TOKEN_ROLES } from '../language/tokens'

/**
 * CSS variables behind all colors, without their `--salp-code-` prefix. A color is its index here.
 * Token roles come first, so a role is a color as well.
 */
export const PALETTE: string[] = [...TOKEN_ROLES]
PALETTE[0] = 'punctuation'

/** Colors that fit into the numbers of a glyph. */
export const MOST_COLORS = 128

/** Adds a color. Call it when a module loads, before any editor exists. */
export function defineColor(name: string): number {
  const known = PALETTE.indexOf(name)
  if (known >= 0) return known
  if (PALETTE.length === MOST_COLORS) throw new Error('Too many editor colors')
  return PALETTE.push(name) - 1
}

export const BACKGROUND = defineColor('background')
export const GUTTER_TEXT = defineColor('gutter')
export const CARET = defineColor('caret')
export const SELECTION = defineColor('selection')
export const ACTIVE_LINE = defineColor('active-line')
export const GUIDE = defineColor('guide')
export const GUIDE_ACTIVE = defineColor('guide-active')
export const LABEL = defineColor('label')
export const BRACKET_PAIR = defineColor('bracket-pair')

/** How a box is filled. */
export const SOLID = 0
export const WAVE = 1
export const OUTLINE = 2
/** The DOM renderer lets the caret blink. A surface draws it like any other box. */
export const BLINKING = 3
const SHAPES = ['solid', 'wave', 'outline', 'caret']
const SHAPE_SHIFT = 8

/** A color and a shape in one number. */
export const paintOf = (color: number, shape = SOLID): number => (shape << SHAPE_SHIFT) | color
export const paintColor = (paint: number): number => paint & ((1 << SHAPE_SHIFT) - 1)
export const paintShape = (paint: number): number => paint >> SHAPE_SHIFT
export const shapeName = (paint: number): string => SHAPES[paintShape(paint)]!
export const colorVariable = (color: number): string => `--salp-code-${PALETTE[color]!}`

/** What the marks of a layer look like. */
export interface MarkStyle {
  readonly paint: number
  /**
   * - `text` fills the place of the marked text, below it.
   * - `under` is a line below the text.
   * - `through` is a line through the text.
   * - `line` fills the whole lines that a mark touches.
   * - `stripe` is a bar along those lines, on the outer edge of the gutter.
   * - `seam` is a short bar there between two lines, above the one that the mark starts.
   * - `icon` is a character in front of the line number where a mark starts.
   */
  readonly place: 'text' | 'under' | 'through' | 'line' | 'stripe' | 'seam' | 'icon'
  readonly icon?: string
}

const STYLES: MarkStyle[] = []
const STYLE_BITS = 8

/**
 * Adds a look for marks. The value of a mark has it in its lowest bits, and the rest is up to the
 * owner of the mark.
 */
export function defineMark(style: MarkStyle): number {
  if (STYLES.length === 1 << STYLE_BITS) throw new Error('Too many editor marks')
  return STYLES.push(style) - 1
}
/** Adds a look that is only a color in some place. It is also the value of a mark without data. */
export const defineColorMark = (place: MarkStyle['place'], color: string, shape = SOLID): number =>
  defineMark({ place, paint: paintOf(defineColor(color), shape) })
export const markValue = (style: number, data: number): number => (data << STYLE_BITS) | style
export const markData = (value: number): number => value >> STYLE_BITS
export const markStyle = (value: number): MarkStyle => STYLES[value & ((1 << STYLE_BITS) - 1)]!
