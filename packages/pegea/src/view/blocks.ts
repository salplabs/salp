import { part } from './element'
import type { Block, LineLayout } from '../layout/lineLayout'
import type { ScrollAxis } from './scrollAxis'

/** Something between two lines. It is as wide as the editor, and can have any height. */
export interface BlockContent {
  readonly line: number
  readonly isAbove: boolean
  /** Inline continuations scroll in both directions. Panels stay at the viewport edge. */
  readonly inline?: boolean
  /** Its height until it was on the screen for the first time. */
  readonly height?: number
  /** Creates the element whenever the block comes close to the screen. */
  render(): HTMLElement
}

export interface BlockHandle {
  /** Changes when lines above it come and go. */
  readonly line: number
  remove(): void
}

class MountedBlock implements Block, BlockHandle {
  line: number
  readonly isAbove: boolean
  height: number
  element: HTMLElement | undefined
  /** The last frame that showed it. */
  frame = 0
  #top = NaN
  #left = NaN
  #width = NaN
  #hidden = 0

  constructor(
    readonly content: BlockContent,
    private readonly owner: Blocks
  ) {
    this.line = content.line
    this.isAbove = content.isAbove
    this.height = content.height ?? 0
  }

  remove(): void {
    this.owner.remove([this])
  }

  mount(): HTMLElement {
    const element = part('block')
    element.append(this.content.render())
    this.#top = this.#left = this.#width = NaN
    this.#hidden = 0
    return (this.element = element)
  }

  place(top: number, left: number, width: number, hidden: number): void {
    const { style } = this.element!
    if (top !== this.#top) style.top = `${(this.#top = top)}px`
    if (left !== this.#left) style.left = `${(this.#left = left)}px`
    if (width !== this.#width) style.width = `${(this.#width = width)}px`
    if (hidden !== this.#hidden) {
      this.#hidden = hidden
      // The text may be wider than the block, and scrolls into view on the right.
      style.clipPath = hidden ? `inset(0 ${-hidden}px 0 ${hidden}px)` : ''
    }
  }
}

/** Keeps the blocks near the screen in the DOM. The others only take up room. */
export class Blocks {
  readonly #mounted: MountedBlock[] = []
  #frame = 0
  readonly #observer = new ResizeObserver(entries => {
    for (const { target } of entries) {
      const block = this.#mounted.find(({ element }) => element === target)
      if (block) this.layout.resizeBlock(block, (target as HTMLElement).offsetHeight)
    }
    // The browser has not painted this frame yet, so nobody sees the wrong height.
    this.changed(true)
  })

  constructor(
    private readonly layer: HTMLElement,
    private readonly layout: LineLayout,
    private readonly changed: (isUrgent: boolean) => void
  ) {}

  add(contents: readonly BlockContent[]): BlockHandle[] {
    const { layout } = this
    const added = contents.map(content => new MountedBlock(content, this))
    // Blocks at the same place stay in the order in which they came.
    layout.setBlocks([...layout.blocks, ...added].sort((a, b) => a.line - b.line))
    this.changed(false)
    return added
  }

  remove(handles: readonly BlockHandle[]): void {
    const removed = new Set<Block>(handles as readonly MountedBlock[])
    this.layout.setBlocks(this.layout.blocks.filter(block => !removed.has(block)))
    this.changed(false)
  }

  /**
   * Shows the blocks between two places in the document. Inline ones scroll sideways with the
   * text. A surface draws the gutter below them, so what is scrolled out there is cut off.
   */
  place(
    from: number,
    to: number,
    base: number,
    width: number,
    across: ScrollAxis,
    isDrawn: boolean
  ): void {
    const layout = this.layout,
      mounted = this.#mounted
    if (!layout.blocks.length && !mounted.length) return
    this.#frame++
    const last = layout.lineAt(to)
    for (let line = layout.lineAt(Math.max(0, from)); line <= last;) {
      const block = layout.blocks[layout.blockFrom(line)]
      if (!block || block.line > last) break
      line = layout.visibleLine(block.line)
      if (line === block.line) this.#placeLine(line, base, width, across, isDrawn)
      line = layout.moveBy(line, 1)
    }
    let kept = 0
    for (const block of mounted) {
      const element = block.element!
      if (block.frame !== this.#frame) {
        // Whoever types in a block can scroll it away without losing anything.
        const isUsed = element.contains(document.activeElement) && layout.blocks.includes(block)
        if (isUsed && !layout.isHidden(block.line))
          this.#placeLine(block.line, base, width, across, isDrawn)
        else {
          this.#observer.unobserve(element)
          element.remove()
          block.element = undefined
          continue
        }
      }
      mounted[kept++] = block
    }
    mounted.length = kept
  }

  dispose(): void {
    this.#observer.disconnect()
  }

  #placeLine(
    line: number,
    base: number,
    width: number,
    across: ScrollAxis,
    isDrawn: boolean
  ): void {
    const { layout } = this
    const blocks = layout.blocks as readonly MountedBlock[]
    let above = layout.outerTopOf(line) - base
    let below = layout.topOf(line) + layout.rowsOf(line) * layout.lineHeight - base
    for (let index = layout.blockFrom(line); blocks[index]?.line === line; index++) {
      const block = blocks[index]!
      block.frame = this.#frame
      if (!block.element) {
        this.layer.append(block.mount())
        this.#observer.observe(block.element!)
        this.#mounted.push(block)
      }
      const { inline } = block.content
      block.place(
        block.isAbove ? above : below,
        (inline ? 0 : across.offset) - across.base,
        width,
        inline && isDrawn ? across.offset : 0
      )
      if (block.isAbove) above += block.height
      else below += block.height
    }
  }
}
