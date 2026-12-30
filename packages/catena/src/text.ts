import { grown } from '@salpland/columns'
import { FONT_SIZE } from './scene'

/** Letters that change with their neighbors, so a text can only be drawn as a whole. */
const JOINED = /[\u0590-\u08ff\u0900-\u0dff\u0e00-\u0fff\u1780-\u17ff\ufb1d-\ufdff\ufe70-\ufeff]/
/** Characters made of several code points. */
const COMBINED = /\p{M}|\p{Cs}|\p{Join_Control}|\p{Variation_Selector}|[\u{10000}-\u{10ffff}]/u
/** Bits of a glyph above its character: the weight. */
export const BOLD = 1

export const fontOf = (family: string, weight: number, size: number): string =>
  `${weight ? 600 : 400} ${size}px ${family}`

let shared: Glyphs | undefined

/**
 * The glyphs of a font, which all graphs share: measuring each letter takes longer than laying out
 * the whole screen. Whoever passes `old` wants others, because a font finished loading.
 */
export function glyphsOf(family: string, old?: Glyphs): Glyphs {
  if (!shared || shared === old || shared.family !== family) shared = new Glyphs(family)
  return shared
}

/**
 * Numbers for characters and their widths. The numbers do not depend on the zoom, so the text of a
 * card is laid out once.
 */
export class Glyphs {
  /** Widths in units of the canvas. */
  advances = new Float32Array(512)
  readonly clusters = ['']
  readonly weights = [0]
  readonly #ascii = new Int32Array(256)
  readonly #others = new Map<string, number>()
  readonly #context: CanvasRenderingContext2D | null
  #segmenter: Intl.Segmenter | undefined
  /** The weight that the context measures. Setting a font takes longer than measuring a letter. */
  #weight = -1

  constructor(readonly family: string) {
    this.#context = document.createElement('canvas').getContext('2d')
    // Some browsers round the widths of small text otherwise.
    if (this.#context) this.#context.textRendering = 'geometricPrecision'
  }

  get count(): number {
    return this.clusters.length
  }

  glyph(cluster: string, weight: number): number {
    const code = cluster.length === 1 ? cluster.charCodeAt(0) : 128
    if (code < 128)
      return (
        this.#ascii[code * 2 + weight]! ||
        (this.#ascii[code * 2 + weight] = this.#add(cluster, weight))
      )
    const key = weight ? `*${cluster}` : cluster
    let glyph = this.#others.get(key)
    if (glyph === undefined) this.#others.set(key, (glyph = this.#add(cluster, weight)))
    return glyph
  }

  #add(cluster: string, weight: number): number {
    const glyph = this.clusters.length
    this.clusters.push(cluster)
    this.weights.push(weight)
    if (glyph >= this.advances.length) this.advances = grown(this.advances, glyph + 1)
    let width = cluster.length * FONT_SIZE * 0.55
    if (this.#context) {
      // System fonts are wider in small sizes, so a large text would tell a wrong width.
      if (weight !== this.#weight) this.#context.font = fontOf(this.family, weight, FONT_SIZE)
      this.#weight = weight
      width = this.#context.measureText(cluster).width
    }
    this.advances[glyph] = width
    return glyph
  }

  /**
   * Writes the glyphs of a text to `into`, cut off with an ellipsis at `width`, and returns how many
   * there are. {@link width} is how wide they are.
   */
  layout(text: string, weight: number, width: number, into: Int32Array): number {
    let count = 0
    let used = 0
    if (JOINED.test(text)) {
      into[0] = this.glyph(text, weight)
      this.width = this.advances[into[0]]!
      return 1
    }
    const end = Math.min(text.length, into.length - 1)
    if (COMBINED.test(text)) {
      this.#segmenter ??= new Intl.Segmenter()
      for (const { segment } of this.#segmenter.segment(text)) {
        if (count >= end) break
        into[count++] = this.glyph(segment, weight)
      }
    } else
      while (count < end) {
        into[count] = this.glyph(text[count]!, weight)
        count++
      }
    for (let at = 0; at < count; at++) used += this.advances[into[at]!]!
    if (used > width) {
      const ellipsis = this.glyph('…', weight)
      used += this.advances[ellipsis]!
      while (count && used > width) used -= this.advances[into[--count]!]!
      into[count++] = ellipsis
    }
    this.width = used
    return count
  }

  /** How wide the last text was. */
  width = 0
}
