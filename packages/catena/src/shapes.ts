import { grown } from '@salpland/columns'

/** Numbers per shape: the one before it with the same key, and five that say what it is. */
const FIELDS = 6

/**
 * What a canvas is about to draw, sorted by how it is painted. Each stroke or fill costs the page and
 * the graphics process a lot more than what is in it. The numbers stay in one array, because the
 * browser frees thousands of old paths all at once, which takes longer than a frame.
 */
export class Shapes {
  #data = new Float32Array(FIELDS * 1024)
  readonly #last = new Int32Array(512).fill(-1)
  /** Nothing is about to be drawn if this is 0. */
  end = 0

  add(key: number, a: number, b: number, c: number, d = 0, e = 0): void {
    const at = this.end
    this.end += FIELDS
    if (this.end > this.#data.length) this.#data = grown(this.#data, this.end)
    const data = this.#data
    data[at] = this.#last[key]!
    data[at + 1] = a
    data[at + 2] = b
    data[at + 3] = c
    data[at + 4] = d
    data[at + 5] = e
    this.#last[key] = at
  }

  /**
   * Makes one path of all shapes with the same key, paints it, and forgets them. They are rectangles
   * with this radius, below 0 only at the top, unless `trace` knows better.
   */
  draw(
    context: CanvasRenderingContext2D,
    paint: (key: number) => void,
    trace = (x: number, y: number, width: number, height: number, radius: number): void =>
      radius
        ? context.roundRect(x, y, width, height, radius < 0 ? [-radius, -radius, 0, 0] : radius)
        : context.rect(x, y, width, height)
  ): void {
    const data = this.#data
    this.#last.forEach((last, key) => {
      if (last < 0) return
      context.beginPath()
      for (let at = last; at >= 0; at = data[at]!)
        trace(data[at + 1]!, data[at + 2]!, data[at + 3]!, data[at + 4]!, data[at + 5]!)
      this.#last[key] = -1
      paint(key)
    })
    this.end = 0
  }
}
