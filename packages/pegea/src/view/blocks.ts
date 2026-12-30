import { part } from './element'
import type { Block } from '../layout/lineLayout'
import type { EditorView } from './editorView'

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

/** The WebGPU gutter is part of the canvas underneath the DOM. */
export function clipGutter(element: HTMLElement, hidden: number) {
  element.style.clipPath = hidden ? `inset(0 0 0 ${hidden}px)` : ''
}

class MountedBlock implements Block, BlockHandle {
  line: number
  readonly isAbove: boolean
  height: number
  element: HTMLElement | undefined
  /** The last frame that showed it. */
  frame = 0
  #top!: number
  #left!: number
  #width!: number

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

  place(top: number, view: EditorView): void {
    if (!this.element) {
      this.#top = this.#left = this.#width = NaN
      this.element = part('block', view.blockLayer)
      this.element.append(this.content.render())
      this.owner.observe(this)
    }
    const { horizontal } = view
    const { inline } = this.content
    const left = inline ? -horizontal.base : horizontal.position
    const hidden = inline && view.renderer ? horizontal.offset : 0
    const width = view.width - view.gutterWidth + hidden
    const { style } = this.element
    if (top !== this.#top) style.top = `${(this.#top = top)}px`
    if (left !== this.#left) style.left = `${(this.#left = left)}px`
    if (width !== this.#width) style.width = `${(this.#width = width)}px`
    if (inline) clipGutter(this.element, hidden)
  }
}

/** Keeps the blocks near the screen in the DOM. The others only take up room. */
export class Blocks {
  readonly #mounted: MountedBlock[] = []
  #frame = 0
  readonly #observer = new ResizeObserver(entries => {
    for (const { target } of entries) {
      const block = this.#mounted.find(({ element }) => element === target)
      if (block) this.view.layout.resizeBlock(block, (target as HTMLElement).offsetHeight)
    }
    // The browser has not painted this frame yet, so nobody sees the wrong height.
    this.view.requestRender()
    this.view.flush()
  })

  constructor(private readonly view: EditorView) {}

  #set(blocks: Block[]) {
    this.view.layout.setBlocks(blocks)
    this.view.requestRender()
  }

  add(contents: readonly BlockContent[]): BlockHandle[] {
    const added = contents.map(content => new MountedBlock(content, this))
    // Blocks at the same place stay in the order in which they came.
    this.#set([...this.view.layout.blocks, ...added].sort((a, b) => a.line - b.line))
    return added
  }

  remove(handles: readonly BlockHandle[]): void {
    const removed = new Set<Block>(handles as readonly MountedBlock[])
    this.#set(this.view.layout.blocks.filter(block => !removed.has(block)))
  }

  /**
   * Shows the blocks between two places in the document. Inline ones scroll sideways with the
   * text. A surface draws the gutter below them, so what is scrolled out there is cut off.
   */
  place(from: number, to: number): void {
    const { layout } = this.view
    const mounted = this.#mounted
    if (!layout.blocks.length && !mounted.length) return
    this.#frame++
    const last = layout.lineAt(to)
    for (let line = layout.lineAt(Math.max(0, from)); line <= last;) {
      const block = layout.blocks[layout.blockFrom(line)]
      if (!block || block.line > last) break
      line = layout.visibleLine(block.line)
      if (line === block.line) this.#placeLine(line)
      line = layout.moveBy(line, 1)
    }
    let kept = 0
    for (const block of mounted) {
      const element = block.element!
      if (block.frame !== this.#frame) {
        // Whoever types in a block can scroll it away without losing anything.
        const isUsed = element.contains(document.activeElement) && layout.blocks.includes(block)
        if (isUsed && !layout.isHidden(block.line)) this.#placeLine(block.line)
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

  observe(block: MountedBlock) {
    this.#observer.observe(block.element!)
    this.#mounted.push(block)
  }

  dispose(): void {
    this.#observer.disconnect()
  }

  #placeLine(line: number): void {
    const { layout, vertical } = this.view
    const { base } = vertical
    const blocks = layout.blocks as readonly MountedBlock[]
    let above = layout.outerTopOf(line) - base
    let below = layout.topOf(line) + layout.rowsOf(line) * layout.lineHeight - base
    for (let index = layout.blockFrom(line); blocks[index]?.line === line; index++) {
      const block = blocks[index]!
      block.frame = this.#frame
      block.place(block.isAbove ? above : below, this.view)
      if (block.isAbove) above += block.height
      else below += block.height
    }
  }
}
