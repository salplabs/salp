import { NONE } from '@salpland/json-source/tape'
import { fitted, NUMBER, rangeOf, VECTOR } from '../control'
import { FIELD } from '../rows'
import type { FormView } from './formView'

/** How far a pointer moves before it is more than a click. */
const SLACK = 4
const HOLD_MS = 450
/** A swipe that goes further than this part of the width does something. */
const SWIPE = 0.3
const SCROLL_EDGE = 32

type Drag =
  | { kind: 'number'; row: number; part: number; start: number; group: string; last: number }
  | { kind: 'move'; row: number; to: number }
  | { kind: 'swipe'; element: HTMLElement; row: number; by: number }
  | { kind: 'divide'; left: number; width: number; share: number }

/** Dragging numbers, rows, the columns, and swiping with a finger. */
export class Gestures {
  private pointer = -1
  private x = 0
  private y = 0
  private row = NONE
  private isValue = false
  private isPrecise = false
  private part = 0
  private drag: Drag | null = null
  private hold: ReturnType<typeof setTimeout> | undefined
  private frame = 0
  private latest: PointerEvent | null = null
  private hasDragged = false
  private readonly drop: HTMLElement
  private readonly divider: HTMLElement

  constructor(private readonly view: FormView) {
    const { element, rowsElement } = view
    const owner = element.ownerDocument
    this.drop = owner.createElement('div')
    this.drop.className = 'form-drop'
    this.drop.hidden = true
    this.divider = owner.createElement('div')
    this.divider.className = 'form-divider'
    rowsElement.append(this.drop, this.divider)
    element.addEventListener('pointerdown', this.onDown)
    element.addEventListener('pointermove', this.onMove)
    element.addEventListener('pointerup', this.onUp)
    element.addEventListener('pointercancel', this.onCancel)
    element.addEventListener('click', event => {
      if (view.isField(event.target)) return
      if (this.hasDragged) this.hasDragged = false
      else view.click(event)
    })
  }

  dispose(): void {
    clearTimeout(this.hold)
    cancelAnimationFrame(this.frame)
  }

  private readonly onDown = (event: PointerEvent): void => {
    const { view } = this
    if (event.button || this.pointer >= 0 || view.isField(event.target)) return
    this.hasDragged = false
    this.pointer = event.pointerId
    this.x = event.clientX
    this.y = event.clientY
    const target = event.target as HTMLElement
    if (target === this.divider) {
      const { left, width } = view.rowsElement.getBoundingClientRect()
      this.drag = { kind: 'divide', left, width, share: 0 }
      this.capture()
      return
    }
    this.row = view.isPin(target) ? NONE : view.rowOf(target)
    this.isValue = !!target.closest('.form-value')
    this.isPrecise = event.pointerType !== 'touch'
    this.part = Number(target.closest<HTMLElement>('[data-part]')?.dataset.part ?? 0)
    if (this.isPrecise || this.row === NONE) return
    this.hold = setTimeout(() => {
      this.hasDragged = true
      this.pointer = -1
      view.element.ownerDocument.defaultView?.navigator.vibrate?.(10)
      view.openMenu(this.row, this.x, this.y)
    }, HOLD_MS)
  }

  private capture(): void {
    clearTimeout(this.hold)
    this.hasDragged = true
    this.view.element.setPointerCapture?.(this.pointer)
  }

  private readonly onMove = (event: PointerEvent): void => {
    if (event.pointerId !== this.pointer) return
    if (!this.drag) {
      const dx = event.clientX - this.x
      const dy = event.clientY - this.y
      if (Math.abs(dx) < SLACK && Math.abs(dy) < SLACK) return
      clearTimeout(this.hold)
      this.drag = this.begin(event, Math.abs(dx) > Math.abs(dy))
      if (!this.drag) {
        // The browser scrolls, or nothing can be dragged here.
        this.pointer = -1
        return
      }
      this.capture()
    }
    // Pointers can report several times within a frame.
    this.latest = event
    this.frame ||= requestAnimationFrame(() => {
      this.frame = 0
      this.follow()
    })
  }

  private begin(event: PointerEvent, isSideways: boolean): Drag | null {
    const { view, row, isValue } = this
    const { form } = view
    const { rows } = form
    if (row === NONE || rows.kind[row] !== FIELD) return null
    const entry = rows.entry[row]!
    const control = form.control(row)
    const isNumber = control === NUMBER || control === VECTOR
    if (isSideways && isValue && isNumber && form.isEditable(row)) {
      view.field.finish(true)
      view.activate(row, true)
      const start = Number(form.tape.value(control === VECTOR ? entry + 1 + this.part : entry))
      const { part } = this
      view.host.gesture?.('start')
      return { kind: 'number', row, part, start, group: form.nextGroup(), last: start }
    }
    if (!this.isPrecise) {
      const element = (event.target as HTMLElement).closest<HTMLElement>('.form-row')
      const canSwipe = isSideways && element && (form.isRemovable(entry) || !form.isAtTop)
      return canSwipe ? { kind: 'swipe', element, row, by: 0 } : null
    }
    if (isSideways || isValue || form.query || !form.isRemovable(entry)) return null
    view.field.finish(true)
    view.activate(row)
    return { kind: 'move', row, to: NONE }
  }

  private follow(): void {
    const { drag, latest, view } = this
    if (!drag || !latest) return
    const { form } = view
    switch (drag.kind) {
      case 'divide': {
        const share = (latest.clientX - drag.left) / drag.width
        drag.share = Math.min(0.75, Math.max(0.2, share))
        view.setNameShare(drag.share)
        break
      }
      case 'number': {
        const isPart = form.control(drag.row) === VECTOR
        const range = rangeOf(isPart ? null : form.schemaOf(drag.row), drag.start)
        const speed = latest.shiftKey ? 10 : latest.altKey ? 0.1 : 1
        const by = (latest.clientX - this.x) / 4
        // Where both ends are known, the width of the value is the range.
        const step = range.isBounded
          ? Math.max(range.step, (range.high - range.low) / 60)
          : range.step
        const next = fitted(drag.start + snapped(by * step * speed, range.step * speed), range)
        if (next === drag.last) return
        drag.last = next
        if (isPart) form.commitPart(drag.row, drag.part, next, drag.group)
        else form.commit(drag.row, next, drag.group)
        break
      }
      case 'swipe': {
        const { rows } = form
        const by = latest.clientX - this.x
        const isAllowed = by < 0 ? form.isRemovable(rows.entry[drag.row]!) : !form.isAtTop
        drag.by = isAllowed ? by : by / 8
        const { style } = drag.element
        style.translate = `${drag.by}px 0`
        style.opacity = by < 0 ? String(Math.max(0.3, 1 + drag.by / 300)) : ''
        break
      }
      case 'move':
        this.drawDrop(drag, latest.clientY)
    }
  }

  /** Shows between which of its siblings a row would go. */
  private drawDrop(drag: Extract<Drag, { kind: 'move' }>, clientY: number): void {
    const { view } = this
    const { form, rowHeight, element } = view
    const { rows, tape } = form
    const { top, bottom } = element.getBoundingClientRect()
    if (clientY < top + SCROLL_EDGE) element.scrollTop -= 8
    else if (clientY > bottom - SCROLL_EDGE) element.scrollTop += 8
    const parent = tape.parent(rows.entry[drag.row]!)
    const y = clientY - view.rowsElement.getBoundingClientRect().top
    const at = Math.round(y / rowHeight)
    let place = 0
    let line = NONE
    let nearest = Infinity
    let end = NONE
    for (let row = 0; row <= rows.count; row++) {
      const isInside = row < rows.count && isWithin(tape, rows.entry[row]!, parent)
      if (isInside) end = row + 1
      const isSibling =
        isInside && rows.kind[row] === FIELD && tape.parent(rows.entry[row]!) === parent
      if (!isSibling && !(row === end && end !== NONE)) continue
      if (Math.abs(row - at) < nearest) {
        nearest = Math.abs(row - at)
        line = row
        drag.to = place
      }
      if (!isSibling) break
      place++
    }
    // Its own place becomes free, so everything behind it moves up.
    if (drag.to > form.placeOf(rows.entry[drag.row]!)) drag.to--
    this.drop.hidden = line === NONE
    this.drop.style.transform = `translateY(${line * rowHeight}px)`
  }

  private readonly onUp = (event: PointerEvent): void => {
    clearTimeout(this.hold)
    if (event.pointerId !== this.pointer) return
    if (this.frame) {
      cancelAnimationFrame(this.frame)
      this.frame = 0
      this.latest = event
      this.follow()
    }
    const { drag, view } = this
    const { form } = view
    this.reset()
    if (drag?.kind === 'divide') view.host.resized?.(drag.share)
    else if (drag?.kind === 'number') view.host.gesture?.('end')
    else if (drag?.kind === 'move' && drag.to !== NONE)
      form.moveTo(form.rows.entry[drag.row]!, drag.to)
    else if (drag?.kind === 'swipe') {
      drag.element.style.translate = drag.element.style.opacity = ''
      if (Math.abs(drag.by) < view.element.clientWidth * SWIPE) return
      if (drag.by > 0) view.leave()
      else form.remove([form.rows.entry[drag.row]!])
    }
  }

  private readonly onCancel = (event: PointerEvent): void => {
    if (event.pointerId !== this.pointer) return
    const { drag } = this
    if (drag?.kind === 'number') this.view.host.gesture?.('end')
    if (drag?.kind === 'swipe') drag.element.style.translate = drag.element.style.opacity = ''
    this.reset()
  }

  private reset(): void {
    clearTimeout(this.hold)
    this.pointer = -1
    this.drag = this.latest = null
    this.drop.hidden = true
  }
}

const snapped = (value: number, step: number) => Math.round(value / step) * step

function isWithin(
  tape: { parent(entry: number): number; after(entry: number): number },
  entry: number,
  parent: number
): boolean {
  return entry > parent && entry < tape.after(parent)
}
