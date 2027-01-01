import type { GraphView } from '@salplabs/catena'
import { leftPin, NONE, ROW } from '@salplabs/catena/graph'
import type { FlowDocument, RowValue } from '@salplabs/editor-flow'
import { Cell } from '~/shared/cell'
import { markRow, rowOf, type RowMark } from './flowMarks'
import type { PaletteSection } from './flowPalette'

/** What floats over the canvas. There is never more than one, and it moves along with its card. */
export type FlowOverlay =
  | {
      readonly kind: 'palette'
      readonly title: string
      readonly x: number
      readonly y: number
      sections(query: string): PaletteSection[]
    }
  | {
      readonly kind: 'value'
      readonly node: number
      index: number
      readonly value: RowValue
    }
  | {
      readonly kind: 'form'
      readonly node: number
      index: number
      readonly pointer: string
      /** Starts with the list of what can be added. */
      readonly isAdding?: boolean
      /** It shows more than its row by now, so it can stay without it. */
      isWide?: boolean
    }

/** The open list, value or form. It stays at its card while the camera moves and the text changes. */
export class FlowOverlays {
  readonly current = new Cell<FlowOverlay | null>(null)
  private mark: RowMark | null = null
  private element: HTMLElement | null = null
  private width = 0
  private height = 0
  private readonly size: ResizeObserver | undefined

  constructor(
    private readonly flow: FlowDocument,
    private readonly view: GraphView
  ) {
    if (typeof ResizeObserver !== 'undefined')
      this.size = new ResizeObserver(([entry]) => {
        const { offsetWidth, offsetHeight } = entry!.target as HTMLElement
        this.width = offsetWidth
        this.height = offsetHeight
        this.place()
      })
  }

  open(overlay: FlowOverlay): void {
    const { firstRow } = this.flow.graph
    this.mark =
      overlay.kind === 'palette'
        ? null
        : markRow(this.flow, firstRow[overlay.node]! + overlay.index)
    this.current.set(overlay)
    this.view.invalidate()
  }

  /** Closes what floats over the canvas, and gives the keyboard back to it. */
  close(hasFocus = true): boolean {
    if (!this.current.now) return false
    this.current.set(null)
    if (hasFocus) this.view.element.focus({ preventScroll: true })
    return true
  }

  /** Closes a value, unless something else has been opened already. */
  closeValue(overlay: FlowOverlay): void {
    if (this.current.now === overlay) this.close(false)
  }

  /** Finds the row of a value or form again after the text has changed, or closes what has lost it. */
  follow(): void {
    const { flow } = this
    const overlay = this.current.now
    if (overlay?.kind === 'palette') this.close()
    else if (overlay && !flow.isBroken) {
      const row = rowOf(flow, this.mark)
      const entry = row === NONE ? NONE : flow.entryOfRow(row)
      const isThere =
        entry !== NONE &&
        (overlay.kind === 'value' || overlay.isWide || flow.tape.pointer(entry) === overlay.pointer)
      if (!isThere) {
        // It stays where it is on the screen.
        if (overlay.kind === 'form' && overlay.isWide) this.mark = null
        else this.close()
      } else {
        overlay.index = flow.graph.indexOfRow(row)
        this.mark = markRow(flow, row)
      }
    }
  }

  /** Runs a change of names, which rows are found by. */
  keepRow(rename: () => void): void {
    const row = rowOf(this.flow, this.mark)
    rename()
    this.mark = markRow(this.flow, row)
  }

  bind(element: HTMLElement): void {
    if (this.element) this.release(this.element)
    this.element = element
    this.size?.observe(element)
    this.place()
  }

  /** The next overlay can be there before the last one is gone. */
  release(element: HTMLElement): void {
    this.size?.unobserve(element)
    if (this.element === element) this.element = null
  }

  /** Runs in every frame, so that overlays stay at their cards while the camera moves. */
  place(): void {
    const { element, view, flow } = this
    const overlay = this.current.now
    if (!element || !overlay) return
    const { scene } = view
    const { graph } = flow
    if (overlay.kind === 'palette') {
      this.put((overlay.x - scene.x) * scene.scale, (overlay.y - scene.y) * scene.scale)
      return
    }
    if (!this.mark) return
    const node = graph.visibleNode(overlay.node) * 4
    const pin = leftPin(graph.firstRow[overlay.node]! + overlay.index)
    const left = (graph.box[node]! - scene.x) * scene.scale
    const middle = (graph.pinY(pin) - scene.y) * scene.scale
    const width = graph.box[node + 2]! * scene.scale
    if (overlay.kind === 'value') {
      // Typing has to be readable, however far away the card is.
      const scale = Math.max(scene.scale, 0.8)
      element.style.width = `${graph.box[node + 2]! - 16}px`
      element.style.transform = `translate(${left + 8 * scene.scale}px, ${middle - (ROW / 2) * scale}px) scale(${scale})`
      return
    }
    const right = left + width + 12
    const isLeft = right + this.width > scene.width - 8 && left - 12 > this.width
    this.put(isLeft ? left - 12 - this.width : right, middle - 20)
  }

  private put(x: number, y: number): void {
    const { scene } = this.view
    const left = Math.max(8, Math.min(x, scene.width - this.width - 8))
    const top = Math.max(8, Math.min(y, scene.height - this.height - 8))
    this.element!.style.transform = `translate(${Math.round(left)}px, ${Math.round(top)}px)`
  }

  dispose(): void {
    this.size?.disconnect()
  }
}
