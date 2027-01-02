import { NONE } from '@salplabs/json-source/tape'
import { fitted, NUMBER, rangeOf, VECTOR } from '../control'
import type { Place } from '../formDocument'
import { FIELD } from '../rows'
import type { FormView } from './formView'
import { make } from './style'

/** How far a pointer moves before it is more than a click. */
const SLACK = 4
const HOLD_MS = 450
/** A swipe that goes further than this part of the width does something. */
const SWIPE = 0.3
const SCROLL_EDGE = 32

type Drag =
  | { kind: 'number'; part: number; start: number; group: symbol; last: number }
  | { kind: 'move'; to: number }
  | { kind: 'swipe'; element: HTMLElement; by: number }
  | { kind: 'divide'; left: number; width: number; share: number }

/** Dragging numbers, rows, the columns, and swiping with a finger. */
export class Gestures {
  private pointer = -1
  private x = 0
  private y = 0
  /** What the pointer went down on. Any edit can move it. */
  private at: Place | null = null
  private isValue = false
  private isPrecise = false
  private part = 0
  private drag: Drag | null = null
  private hold: ReturnType<typeof setTimeout> | undefined
  private frame = 0
  private latest: PointerEvent | null = null
  private hasDragged = false
  /** The row that a click is for, and the element that it was on. */
  private pressed: { readonly at: Place; readonly element: Element } | null = null
  private readonly drop: HTMLElement
  private readonly divider: HTMLElement

  constructor(private readonly view: FormView) {
    const { element, rowsElement } = view
    const owner = element.ownerDocument
    this.drop = make(owner, 'div', 'form-drop')
    this.drop.hidden = true
    this.divider = make(owner, 'div', 'form-divider')
    rowsElement.append(this.drop, this.divider)
    element.addEventListener('pointerdown', this.onDown)
    element.addEventListener('pointermove', this.onMove)
    element.addEventListener('pointerup', this.onUp)
    element.addEventListener('pointercancel', this.onCancel)
    element.addEventListener('click', event => {
      if (view.isField(event.target)) return
      if (this.hasDragged) this.hasDragged = false
      else this.click(event)
    })
  }

  dispose(): void {
    clearTimeout(this.hold)
    cancelAnimationFrame(this.frame)
  }

  /** What the pointer went down on counts, even if an edit has moved it since then. */
  private click(event: MouseEvent): void {
    const { view, pressed } = this
    this.pressed = null
    const element = rowElementOf(event)
    const isSame = !!pressed && pressed.element === element
    view.click(event, isSame ? view.form.rowAt(pressed.at) : view.rowOf(element))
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
    const row = view.isPin(target) ? NONE : view.rowOf(target)
    this.at = row === NONE ? null : view.form.placeAt(row)
    this.pressed = this.at && { at: this.at, element: rowElementOf(event)! }
    this.isValue = !!target.closest('.form-value')
    this.isPrecise = event.pointerType !== 'touch'
    this.part = Number(target.closest<HTMLElement>('[data-part]')?.dataset.part ?? 0)
    if (this.isPrecise || !this.at) return
    this.hold = setTimeout(() => {
      this.hasDragged = true
      this.pointer = -1
      const { row } = this
      if (row === NONE) return
      view.element.ownerDocument.defaultView?.navigator.vibrate?.(10)
      view.openMenu(row, this.x, this.y)
    }, HOLD_MS)
  }

  private get row(): number {
    return this.at ? this.view.form.rowAt(this.at) : NONE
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
    const isField = row !== NONE && form.rows.kind[row] === FIELD
    if (isSideways && isValue && isField && isNumber(form.control(row)) && form.isEditable(row)) {
      view.field.finish(true)
      // What was typed can have moved it.
      const { row } = this
      if (row === NONE) return null
      view.activate(row, true)
      form.held = this.at!.handle
      const entry = form.rows.entry[row]!
      const control = form.control(row)
      const start = Number(form.tape.value(control === VECTOR ? entry + 1 + this.part : entry))
      const { part } = this
      view.host.gesture?.('start')
      return { kind: 'number', part, start, group: Symbol(), last: start }
    }
    if (!this.isPrecise) {
      if (!isSideways || !(this.canRemove(row) || !form.isAtTop)) return null
      return { kind: 'swipe', element: rowElementOf(event) ?? view.rowsElement, by: 0 }
    }
    if (isSideways || isValue || form.query || !this.canRemove(row)) return null
    view.field.finish(true)
    view.activate(row)
    return { kind: 'move', to: NONE }
  }

  private canRemove(row: number): boolean {
    const { form } = this.view
    const { kind, entry } = form.rows
    return row !== NONE && kind[row] === FIELD && form.isRemovable(entry[row]!)
  }

  private follow(): void {
    const { drag, latest, view } = this
    if (!drag || !latest) return
    const { form } = view
    if (drag.kind === 'divide') {
      const share = (latest.clientX - drag.left) / drag.width
      drag.share = Math.min(0.75, Math.max(0.2, share))
      view.setNameShare(drag.share)
      return
    }
    const { row } = this
    // It was removed, or its element shows something else.
    const control = drag.kind === 'number' && row !== NONE ? form.control(row) : NONE
    const isGone =
      (row === NONE && !!this.at) ||
      (drag.kind === 'number' && !isNumber(control)) ||
      (drag.kind === 'swipe' && view.rowOf(drag.element) !== row)
    if (isGone) {
      this.reset()
      return
    }
    switch (drag.kind) {
      case 'number': {
        const isPart = control === VECTOR
        const range = rangeOf(isPart ? null : form.schemaOf(row), drag.start)
        const speed = latest.shiftKey ? 10 : latest.altKey ? 0.1 : 1
        const by = (latest.clientX - this.x) / 4
        // Where both ends are known, the width of the value is the range.
        const step = range.isBounded
          ? Math.max(range.step, (range.high - range.low) / 60)
          : range.step
        const next = fitted(drag.start + snapped(by * step * speed, range.step * speed), range)
        if (next === drag.last) return
        drag.last = next
        if (isPart) form.commitPart(row, drag.part, next, drag.group)
        else form.commit(row, next, drag.group)
        break
      }
      case 'swipe': {
        const by = latest.clientX - this.x
        const isAllowed = by < 0 ? this.canRemove(row) : !form.isAtTop
        drag.by = isAllowed ? by : by / 8
        const { style } = drag.element
        style.translate = `${drag.by}px 0`
        style.opacity = by < 0 ? String(Math.max(0.3, 1 + drag.by / 300)) : ''
        break
      }
      case 'move':
        this.drawDrop(drag, row, latest.clientY)
    }
  }

  /** Shows between which of its siblings a row would go. */
  private drawDrop(drag: Extract<Drag, { kind: 'move' }>, dragged: number, clientY: number): void {
    const { view } = this
    const { form, rowHeight, element } = view
    const { rows, tape } = form
    const { top, bottom } = element.getBoundingClientRect()
    if (clientY < top + SCROLL_EDGE) element.scrollTop -= 8
    else if (clientY > bottom - SCROLL_EDGE) element.scrollTop += 8
    const parent = tape.parent(rows.entry[dragged]!)
    const y = clientY - view.rowsElement.getBoundingClientRect().top
    const at = Math.round(y / rowHeight)
    const group = rows.parent[dragged]!
    const last = group === NONE ? rows.count : rows.after(group)
    let place = 0
    let line = NONE
    let nearest = Infinity
    let end = NONE
    const offer = (row: number) => {
      const distance = Math.abs(row - at)
      if (distance >= nearest) return
      nearest = distance
      line = row
      drag.to = place
    }
    // Comments between the siblings belong to the group around them.
    for (let row = group + 1; row < last; row++) {
      if (!isWithin(tape, rows.entry[row]!, parent)) continue
      end = row + 1
      if (rows.kind[row] !== FIELD || tape.parent(rows.entry[row]!) !== parent) continue
      offer(row)
      place++
    }
    if (end !== NONE) offer(end)
    // Its own place becomes free, so everything behind it moves up.
    if (drag.to > tape.indexOf(rows.entry[dragged]!)) drag.to--
    this.drop.hidden = line === NONE
    this.drop.style.transform = `translateY(${line * rowHeight}px)`
  }

  private readonly onUp = (event: PointerEvent): void => {
    clearTimeout(this.hold)
    if (event.pointerId !== this.pointer) return
    if (this.drag) {
      this.latest = event
      this.follow()
    }
    const { drag, view, row } = this
    const { form } = view
    this.reset()
    if (drag?.kind === 'divide') view.host.resized?.(drag.share)
    else if (drag?.kind === 'move' && drag.to !== NONE) form.moveTo(form.rows.entry[row]!, drag.to)
    else if (drag?.kind === 'swipe') {
      if (Math.abs(drag.by) < view.element.clientWidth * SWIPE) return
      if (drag.by > 0) view.leave()
      else if (this.canRemove(row)) form.remove([form.rows.entry[row]!])
    }
  }

  private readonly onCancel = (event: PointerEvent): void => {
    if (event.pointerId !== this.pointer) return
    this.reset()
  }

  private reset(): void {
    const { drag } = this
    if (drag?.kind === 'number') {
      this.view.form.held = NONE
      this.view.host.gesture?.('end')
    }
    if (drag?.kind === 'swipe') drag.element.style.translate = drag.element.style.opacity = ''
    clearTimeout(this.hold)
    cancelAnimationFrame(this.frame)
    this.frame = 0
    this.pointer = -1
    this.drag = this.latest = this.at = null
    this.drop.hidden = true
  }
}

const isNumber = (control: number) => control === NUMBER || control === VECTOR
const rowElementOf = ({ target }: Event) =>
  (target as HTMLElement).closest<HTMLElement>('.form-row')

const snapped = (value: number, step: number) => Math.round(value / step) * step

function isWithin(
  tape: { parent(entry: number): number; after(entry: number): number },
  entry: number,
  parent: number
): boolean {
  return entry > parent && entry < tape.after(parent)
}
