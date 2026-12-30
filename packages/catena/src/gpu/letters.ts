import { FRAME, FRAME_HEADER, type Graph, HEADER, ROW, SLOT_BITS, type Texts } from '../graph'
import { FONT_SIZE, MOST_DETAIL, TEXT_INSET } from '../scene'
import { grown } from '@salpland/columns'
import { Ranges, type SlotSet } from '../slots'
import { BOLD, type Glyphs } from '../text'
import { GLYPH, MUTED, PARTS, SMALL, TEXT } from './shader'

/** Sending letters that did not change is cheaper than another upload up to this many. */
const NEAR = 512
/** With more changed places than this, one large upload is cheaper than many small ones. */
const MOST_UPLOADS = 64

type TextGlyphs = Pick<Glyphs, 'layout' | 'width' | 'advances'>

/**
 * The letters of all texts that were visible so far, ready for the GPU. Every node has a range, and
 * what no node uses is empty, since one call to draw reaches across such gaps.
 */
export class Letters {
  data = new Int32Array(GLYPH * 1024)
  first = new Int32Array(64)
  count = new Int32Array(64)
  /** Pairs of the first letter that has to be uploaded and the one after the last. */
  readonly changed: number[] = []

  /** A negative capacity means the text must be laid out again. Zero means unseen. */
  #room = new Int32Array(64)
  readonly #ranges = new Ranges()
  readonly #line = new Int32Array(256)
  /** Stage one node so its range only needs to fit the glyphs left after clipping. */
  #staged = new Int32Array(GLYPH * 128)
  #written = 0

  constructor(
    private readonly graph: Graph,
    private readonly texts: Texts
  ) {}

  /** Notes which nodes have other texts than before. */
  change({ list, count }: Pick<SlotSet, 'list' | 'count'>): void {
    for (let at = 0; at < count; at++) {
      const node = list[at]!
      if (!this.#room[node]) continue
      if (this.graph.isLive(node)) this.#room[node] = -Math.abs(this.#room[node]!)
      else this.#move(node, 0)
    }
  }

  /** Lays out the texts of nodes that are visible, unless that was done before. */
  layout(nodes: Int32Array, count: number, glyphs: TextGlyphs): void {
    const end = this.graph.nodeEnd
    if (end > this.#room.length) {
      this.first = grown(this.first, end)
      this.count = grown(this.count, end)
      this.#room = grown(this.#room, end)
    }
    for (let at = 0; at < count; at++) {
      const node = nodes[at]!
      if (this.#room[node]! > 0) continue
      this.#room[node] = -this.#room[node]!
      this.#layoutNode(node, glyphs)
    }
  }

  #layoutNode(node: number, glyphs: TextGlyphs): void {
    const { graph, texts } = this
    const rows = graph.rowCount[node]!
    const firstRow = graph.firstRow[node]!
    this.#written = 0
    const width = graph.box[node * 4 + 2]!
    const isFrame = graph.hasFlag(node, FRAME)
    const header = isFrame ? FRAME_HEADER : HEADER
    for (let index = 0; index < rows; index++) {
      const row = firstRow + index
      const top = index ? header + (index - 0.5) * ROW : header / 2
      const small = index ? SMALL : 0
      const label = texts.label(row)
      const detail = texts.detail(row)
      // Both get what they need, but the detail at most half of the row.
      let used = 0
      if (detail) {
        const most = (width - TEXT_INSET * 2) * (label ? MOST_DETAIL : 1)
        const count = glyphs.layout(detail, 0, most, this.#line)
        used = glyphs.width
        this.#write(node, count, width - TEXT_INSET - used, top, MUTED | small, glyphs.advances)
        used += 8
      }
      const weight = index ? 0 : BOLD
      const count = glyphs.layout(label, weight, width - TEXT_INSET * 2 - used, this.#line)
      const paint = (index ? MUTED : TEXT) | small
      const name = isFrame && !index ? Math.ceil(glyphs.width) << 16 : 0
      this.#write(node, count, TEXT_INSET, top, paint, glyphs.advances, name)
    }
    const needed = Math.max(8, this.#written)
    if (needed > this.#room[node]!) this.#move(node, needed)
    const first = this.first[node]!
    this.data.set(this.#staged.subarray(0, this.#written * GLYPH), first * GLYPH)
    const end = first + this.#written
    const last = Math.max(end, first + this.count[node]!)
    this.data.fill(0, end * GLYPH, last * GLYPH)
    this.count[node] = this.#written
    this.#touch(first, last)
  }

  /** Gives a node another range, or none, and leaves nothing behind in its old one. */
  #move(node: number, needed: number): void {
    const room = Math.abs(this.#room[node]!)
    if (room) {
      const first = this.first[node]!
      const last = first + this.count[node]!
      this.data.fill(0, first * GLYPH, last * GLYPH)
      this.#touch(first, last)
      this.#ranges.release(first, room)
    }
    const next = Ranges.sizeFor(needed)
    this.first[node] = next ? this.#ranges.take(next) : 0
    this.count[node] = 0
    this.#room[node] = next
    if (this.#ranges.end * GLYPH > this.data.length)
      this.data = grown(this.data, this.#ranges.end * GLYPH)
  }

  #touch(first: number, last: number): void {
    if (last <= first) return
    const { changed } = this
    const at = changed.length - 2
    const isNear = at >= 0 && first <= changed[at + 1]! + NEAR && last >= changed[at]! - NEAR
    if (isNear || at === (MOST_UPLOADS - 1) * 2) {
      changed[at] = Math.min(changed[at]!, first)
      changed[at + 1] = Math.max(changed[at + 1]!, last)
    } else changed.push(first, last)
  }

  #write(
    node: number,
    count: number,
    left: number,
    middle: number,
    paint: number,
    advances: ArrayLike<number>,
    name = 0
  ): void {
    let at = this.#written * GLYPH
    this.#written += count
    if (this.#written * GLYPH > this.#staged.length)
      this.#staged = grown(this.#staged, this.#written * GLYPH)
    const data = this.#staged
    const line = this.#line
    const top = Math.round((middle + FONT_SIZE * 0.36) * PARTS) << 16
    for (let index = 0; index < count; index++) {
      const glyph = line[index]!
      data[at++] = node | (paint << SLOT_BITS)
      data[at++] = Math.max(0, Math.round(left * PARTS)) | top
      data[at++] = glyph | name
      left += advances[glyph]!
    }
  }
}
