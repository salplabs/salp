import { BLINKING, colorVariable, paintColor, paintOf, paintShape, shapeName } from './palette'
import type { Surface } from './surface'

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
const FIELDS = 5

/** Collects boxes for a surface. */
export class BoxList implements Boxes {
  private values = new Float64Array(64 * FIELDS)
  private readonly texts: (string | undefined)[] = []
  private count = 0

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
    const at = this.count * FIELDS
    if (at === this.values.length) {
      const larger = new Float64Array(at * 2)
      larger.set(this.values)
      this.values = larger
    }
    const { values } = this
    this.texts[this.count++] = text
    values[at] = paint
    values[at + 1] = left
    values[at + 2] = top
    values[at + 3] = width
    values[at + 4] = height
  }

  finish(): void {}

  draw(surface: Surface, left: number, top: number, showsCarets = true): void {
    const { values, texts, count } = this
    for (let index = 0, at = 0; index < count; index++, at += FIELDS) {
      const paint = values[at]!
      const x = values[at + 1]! + left
      const y = values[at + 2]! + top
      const text = texts[index]
      if (text !== undefined) surface.text(text, x, y, paintColor(paint))
      else if (paintShape(paint) !== BLINKING)
        surface.box(paint, x, y, values[at + 3]!, values[at + 4]!)
      else if (showsCarets) surface.box(paintColor(paint), x, y, values[at + 3]!, values[at + 4]!)
    }
  }
}

/**
 * The boxes of a layer as elements. They are reused from one frame to the next, and their last
 * boxes are kept in one array, so a box that did not move costs a few comparisons.
 */
export class Shapes implements Boxes {
  private readonly elements: HTMLElement[] = []
  private readonly texts: (string | undefined)[] = []
  private boxes = new Float64Array(64 * FIELDS).fill(NaN)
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
    const at = index * FIELDS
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
    this.boxes.fill(NaN, count * FIELDS, elements.length * FIELDS)
    for (let index = count; index < elements.length; index++) elements[index]!.remove()
    elements.length = this.texts.length = count
  }
}

export const caretPaint = (color: number): number => paintOf(color, BLINKING)
