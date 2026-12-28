import { BLINKING, colorVariable, paintColor, paintOf, shapeName } from './palette'

/** Room for the fold buttons behind the line numbers. */
export const FOLD_WIDTH = 16

/** A layer of rectangles and short texts. Starting and finishing it takes in what a frame has. */
export interface Boxes {
  start(): void
  /** `paint` is a color of the palette and a shape. A box with text is as wide as the text. */
  place(
    paint: number,
    left: number,
    top: number,
    width: number,
    height: number,
    text?: string
  ): void
  finish(): void
}

/** Numbers per box: paint, left, top, width and height. */
export const BOX_FIELDS = 5

/**
 * The boxes of a layer as elements. They are reused from one frame to the next, and their last
 * boxes are kept in one array, so a box that did not move costs a few comparisons.
 */
export class Shapes implements Boxes {
  private readonly elements: HTMLElement[] = []
  private readonly texts: (string | undefined)[] = []
  private boxes = new Float64Array(64 * BOX_FIELDS).fill(NaN)
  private count = 0

  constructor(private readonly layer: HTMLElement) {}

  start(): void {
    this.count = 0
  }

  place(
    paint: number,
    left: number,
    top: number,
    width: number,
    height: number,
    text?: string
  ): void {
    const index = this.count++
    const at = index * BOX_FIELDS
    const { elements, texts } = this
    let shape = elements[index]
    if (!shape) {
      shape = elements[index] = document.createElement('div')
      this.layer.append(shape)
      if (at === this.boxes.length) {
        const larger = new Float64Array(at * 2).fill(NaN)
        larger.set(this.boxes)
        this.boxes = larger
      }
    }
    const { boxes } = this
    const { style } = shape
    if (boxes[at] !== paint) {
      shape.className = `salp-code-box salp-code-${shapeName(paint)}`
      style.setProperty('--salp-code-paint', `var(${colorVariable(paintColor(paint))})`)
      boxes[at] = paint
    }
    if (texts[index] !== text) shape.textContent = (texts[index] = text) ?? ''
    if (boxes[at + 1] !== left) style.left = `${(boxes[at + 1] = left)}px`
    if (boxes[at + 2] !== top) style.top = `${(boxes[at + 2] = top)}px`
    if (boxes[at + 3] !== width) style.width = `${(boxes[at + 3] = width)}px`
    if (boxes[at + 4] !== height) style.height = `${(boxes[at + 4] = height)}px`
  }

  finish(): void {
    const { elements, count } = this
    if (elements.length === count) return
    this.boxes.fill(NaN, count * BOX_FIELDS, elements.length * BOX_FIELDS)
    for (let index = count; index < elements.length; index++) elements[index]!.remove()
    elements.length = this.texts.length = count
  }
}

export const caretPaint = (color: number): number => paintOf(color, BLINKING)
