import { FRAME, FRAME_HEADER, type Graph, HEADER, ROW, SLOT_BITS } from '../graph'
import { FONT_SIZE, TEXT_INSET } from '../scene'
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

  #room = new Int32Array(64)
  #isStale = new Uint8Array(64)
  #staleCount = 0
  readonly #ranges = new Ranges()
  readonly #line = new Int32Array(256)
  /** Stage one node so its range only needs to fit the glyphs left after clipping. */
  #staged = new Int32Array(GLYPH * 128)
  #written = 0

  constructor(private readonly graph: Graph) {}

  /** Notes which nodes have other texts than before. */
  change({ list, count }: Pick<SlotSet, 'list' | 'count'>): void {
    for (let at = 0; at < count; at++) {
      const node = list[at]!
      if (node >= this.first.length) {
        this.first = grown(this.first, node + 1)
        this.count = grown(this.count, node + 1)
        this.#room = grown(this.#room, node + 1)
        this.#isStale = grown(this.#isStale, node + 1)
      }
      const isLive = this.graph.isLive(node)
      if (!isLive) this.#move(node, 0)
      this.#staleCount += Number(isLive) - this.#isStale[node]!
      this.#isStale[node] = Number(isLive)
    }
  }

  /** Lays out the texts of nodes that are visible, unless that was done before. */
  layout(nodes: Int32Array, count: number, glyphs: TextGlyphs): void {
    if (!this.#staleCount) return
    for (let at = 0; at < count; at++) {
      const node = nodes[at]!
      if (!this.#isStale[node]) continue
      this.#isStale[node] = 0
      this.#staleCount--
      this.#layoutNode(node, glyphs)
    }
  }

  #layoutNode(node: number, glyphs: TextGlyphs): void {
    const { graph } = this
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
      const label = graph.strings.text(graph.label[row]!)
      const detail = graph.strings.text(graph.detail[row]!)
      // Both get what they need, but the detail at most half of the row.
      let used = 0
      if (detail) {
        const most = (width - TEXT_INSET * 2) * (label ? 0.55 : 1)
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
    if (this.#written > this.#room[node]!) this.#move(node, this.#written)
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
    const room = this.#room[node]!
    if (room) {
      const first = this.first[node]!
      const last = first + this.count[node]!
      this.data.fill(0, first * GLYPH, last * GLYPH)
      this.#touch(first, last)
      this.#ranges.release(first, room)
    }
    const next = needed ? Math.max(8, Ranges.sizeFor(needed)) : 0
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
