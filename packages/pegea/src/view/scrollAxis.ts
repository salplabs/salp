/** Elements taller than this lose precision or are cut off in some browsers. */
const LARGEST_ELEMENT = 8_000_000
/** Longer moves between two scroll events come from dragging the scrollbar, not from scrolling. */
const JUMP = 6000
/** Next to the ends of the document, the scrollbar is exact instead of proportional. */
const EXACT = 20_000

/**
 * One scroll direction of a document that can be larger than the browser's largest element.
 *
 * Scrolling moves the document by the same distance as the page, so it feels native. Dragging the
 * scrollbar instead moves it proportionally, so the ends of the scrollbar reach the ends of the
 * document. `base` is the distance between the two coordinate systems.
 */
export class ScrollAxis {
  /** Size of the document. */
  #total = 0
  #viewport = 0
  /** Where the browser's scroll position was last. */
  #physical = 0
  /** Document coordinate of the scrolled element's start. */
  base = 0

  constructor(private readonly limit = LARGEST_ELEMENT) {}

  /** First visible document coordinate. */
  get offset(): number {
    return this.#physical + this.base
  }

  /** Where the browser should be scrolled to. */
  get position(): number {
    return this.#physical
  }

  /** Size that the scrolled element should have. */
  get elementSize(): number {
    return Math.min(this.#total, this.limit)
  }

  get #maxOffset(): number {
    return Math.max(0, this.#total - this.#viewport)
  }

  get #maxPhysical(): number {
    return Math.max(0, this.elementSize - this.#viewport)
  }

  /** Each of these returns the browser scroll position to set, or null to leave it. */
  resize(total: number, viewport: number): number | null {
    if (total === this.#total && viewport === this.#viewport) return null
    this.#total = total
    this.#viewport = viewport
    // The browser itself clamps the position of an element that fits.
    if (total <= this.limit && this.base === 0) return null
    return this.offset > this.#maxOffset || total <= this.limit
      ? this.#anchor(Math.min(this.offset, this.#maxOffset))
      : null
  }

  scrolled(position: number): number | null {
    const moved = position - this.#physical
    this.#physical = position
    if (this.#total <= this.limit) {
      this.base = 0
      return null
    }
    if (Math.abs(moved) > JUMP) {
      this.base = Math.round((position / this.#maxPhysical) * this.#maxOffset) - position
      return null
    }
    const offset = Math.max(0, Math.min(this.offset, this.#maxOffset))
    const atEdge =
      position <= 0 ? offset > 0 : position >= this.#maxPhysical && offset < this.#maxOffset
    if (atEdge || offset !== this.offset) return this.#anchor(offset)
    return null
  }

  scrollTo(offset: number): number | null {
    offset = Math.round(Math.max(0, Math.min(offset, this.#maxOffset)))
    const near = offset - this.base
    if (this.#total <= this.limit) this.base = 0
    else if (near <= 0 || near >= this.#maxPhysical || Math.abs(near - this.#physical) > JUMP)
      return this.#anchor(offset)
    const position = offset - this.base
    if (position === this.#physical) return null
    this.#physical = position
    return position
  }

  /**
   * Puts the browser's scroll position where it is proportional to the document's, with room to
   * keep scrolling in both directions.
   */
  #anchor(offset: number): number {
    const maxOffset = this.#maxOffset
    const maxPhysical = this.#maxPhysical
    const exact = Math.min(EXACT, maxPhysical / 4)
    const fromEnd = maxOffset - offset
    if (this.#total <= this.limit || offset < exact) this.#physical = offset
    else if (fromEnd < exact) this.#physical = maxPhysical - fromEnd
    else {
      const proportional = Math.round((offset / maxOffset) * maxPhysical)
      this.#physical = Math.max(exact, Math.min(proportional, maxPhysical - exact))
    }
    this.base = offset - this.#physical
    return this.#physical
  }
}
