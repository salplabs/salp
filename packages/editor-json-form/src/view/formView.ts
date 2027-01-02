import { ARRAY, NONE, OBJECT } from '@salplabs/json-source/tape'
import { TOGGLE } from '../control'
import type { Candidate, FormDocument } from '../formDocument'
import type { FormOption, FormSchema } from '../formSchema'
import { humanizeKey } from '../formValues'
import { ABSENT, COMMENT, FIELD, PROBLEM } from '../rows'
import { commandForKey, run, toggle, use, type FormCommand } from './commands'
import { Field, type CodeField } from './field'
import { Gestures } from './gestures'
import { Picker } from './picker'
import { RowElement } from './rowElement'
import { addStyle, make, mark } from './style'

/** What a form needs from the app around it. It works without any of it. */
export interface FormHost {
  /** Shows where the value of the active row is defined. */
  goToDefinition?(): void
  commandForKey?(event: KeyboardEvent): FormCommand | undefined
  /** Values that only the project knows, such as the names of its blocks. */
  options?(entry: number): Promise<readonly FormOption[]>
  /** Edits code in place of the input. `leave` goes on to another value if it gets a step. */
  openCode?(
    parent: HTMLElement,
    row: number,
    leave: (isApplied: boolean, step?: 1 | -1) => void
  ): CodeField | null
  /** Code in its colors. */
  paintCode?(text: string, schema: FormSchema): Node
  /** The menu for the active row is about to open, with the `contextmenu` event that comes next. */
  menu?(): void
  commentError?(message: string): void
  copy?(text: string): void
  /** A value changes step by step, which is a single change in the end. */
  gesture?(phase: 'start' | 'end'): void
  /** Other rows are visible, or something about them has changed. */
  drawn?(first: number, last: number): void
  /** Another row is active. */
  moved?(): void
  /** The user has other columns. */
  resized?(share: number): void
}

const OVERSCAN = 3
const MOST_PINS = 5
const ROW = 28
const TOUCH_ROW = 52

let viewCount = 0

/**
 * The rows of a form on the screen. Only what is visible has elements, and they are used again for
 * other rows. One input moves to the value that is edited.
 */
export class FormView {
  readonly element: HTMLElement
  readonly rowsElement: HTMLElement
  readonly picker: Picker
  readonly field: Field
  rowHeight = ROW
  isTouch = false
  showsKeys = false
  /** The Tab key goes on to the next value, because it has led here. */
  isTabbing = false

  private readonly id = `form-${++viewCount}`
  private readonly pinsElement: HTMLElement
  private readonly tools: HTMLElement
  private readonly addButton: HTMLButtonElement
  private readonly pool: RowElement[] = []
  private readonly pins: RowElement[] = []
  private readonly gestures: Gestures
  private readonly stop: () => void
  private readonly size: ResizeObserver | undefined
  private readonly scrolls = new Map<string, number>()
  private frame = 0
  private hint = 0
  /** Everything has to be drawn again, or else only these rows. */
  private isStale = true
  /** The rows on the screen are not those of the form any more. */
  private isRelisted = false
  private readonly stale: number[] = []
  private height = 0
  /** How far it is scrolled. */
  top = 0
  private first = 0
  private last = -1
  private listed = -1
  private toolsRow = NONE
  /** The element that screen readers are told about. */
  private described = NONE
  /** Where a selection with the shift key starts. */
  private anchor = NONE

  constructor(
    readonly form: FormDocument,
    readonly host: FormHost,
    owner: Document = document
  ) {
    addStyle(owner)
    this.element = make(owner, 'div', 'form')
    this.element.tabIndex = 0
    this.element.setAttribute('role', 'tree')
    this.element.setAttribute('aria-multiselectable', 'true')
    this.pinsElement = make(owner, 'div', 'form-pins')
    this.pinsElement.setAttribute('aria-hidden', 'true')
    this.rowsElement = make(owner, 'div', 'form-rows')
    this.rowsElement.setAttribute('role', 'presentation')
    this.tools = make(owner, 'div', 'form-tools')
    this.tools.hidden = true
    this.addButton = this.tool('+', 'Add', () => this.add(this.form.rows.entry[this.toolsRow]!))
    this.tool('', 'More', button => {
      const { left, bottom } = button.getBoundingClientRect()
      this.openMenu(this.toolsRow, left, bottom)
    })
    this.picker = new Picker(this.element)
    this.field = new Field(this)
    this.rowsElement.append(this.tools, ...this.field.elements)
    this.element.prepend(this.pinsElement, this.rowsElement)
    this.gestures = new Gestures(this)

    const { element } = this
    element.addEventListener('scroll', this.onScroll, { passive: true })
    element.addEventListener('keydown', this.onKey)
    element.addEventListener('pointerover', this.onHover)
    element.addEventListener('pointerleave', () => (this.tools.hidden = true))
    element.addEventListener('contextmenu', event => {
      if (this.isField(event.target)) return event.stopPropagation()
      const row = this.rowOf(event.target)
      const isOwn = event.isTrusted && (event as PointerEvent).pointerType === 'touch'
      // A finger that stays down has opened the menu already.
      if (row === NONE || !host.menu || isOwn) {
        event.preventDefault()
        event.stopPropagation()
        return
      }
      this.activate(row, true)
      this.flush()
      host.menu()
    })
    element.addEventListener('copy', event => this.onCopy(event, false))
    element.addEventListener('cut', event => this.onCopy(event, true))
    element.addEventListener('paste', event => {
      if (this.isField(event.target)) return
      const text = event.clipboardData?.getData('text/plain')
      if (text && form.paste(text)) event.preventDefault()
    })
    if (typeof ResizeObserver !== 'undefined') {
      this.size = new ResizeObserver(([entry]) => {
        const { height } = entry!.contentRect
        // Without a height, it is not on the page.
        if (!height || height === this.height) return
        this.height = height
        this.draw()
      })
      this.size.observe(element)
    }
    this.stop = form.subscribe(this.onForm)
    this.invalidate()
  }

  private tool(text: string, label: string, act: (button: HTMLElement) => void): HTMLButtonElement {
    const button = make(this.element.ownerDocument, 'button')
    button.type = 'button'
    button.tabIndex = -1
    button.textContent = text
    button.title = label
    button.setAttribute('aria-label', label)
    button.addEventListener('click', event => {
      event.stopPropagation()
      act(button)
    })
    this.tools.append(button)
    return button
  }

  dispose(): void {
    this.field.finish(true)
    this.stop()
    this.size?.disconnect()
    cancelAnimationFrame(this.frame)
    clearTimeout(this.hint)
    this.frame = -1
    this.gestures.dispose()
    this.picker.dispose()
    this.element.remove()
  }

  // Drawing

  /** Everything is drawn again with the next frame, or only one row. */
  invalidate(row = NONE): void {
    if (row === NONE) this.isStale = true
    else if (!this.stale.includes(row)) this.stale.push(row)
    this.frame ||= requestAnimationFrame(() => {
      this.frame = 0
      this.draw()
    })
  }

  /** Draws what is waiting right away, for tests and before something is measured. */
  flush(): void {
    if (this.frame > 0) cancelAnimationFrame(this.frame)
    this.frame = 0
    this.draw()
  }

  private readonly onForm = (isSameShape: boolean): void => {
    if (!isSameShape) {
      this.isRelisted = true
      this.anchor = NONE
      this.tools.hidden = true
      this.field.follow()
      this.host.moved?.()
    }
    this.invalidate()
  }

  private readonly onScroll = (): void => {
    const { scrollTop } = this.element
    // Whoever scrolls the form from here has drawn it already.
    if (scrollTop === this.top) return
    this.top = scrollTop
    this.draw()
  }

  private draw(): void {
    const { form, pool, rowHeight, rowsElement, element, id, stale, isStale: isFresh } = this
    this.isStale = false
    this.isRelisted = false
    const { rows } = form
    const { count } = rows
    const height = this.height || element.clientHeight || 600
    this.measure()
    const first = Math.max(0, Math.floor(this.top / rowHeight) - OVERSCAN)
    const last = Math.min(count, Math.ceil((this.top + height) / rowHeight) + OVERSCAN) - 1
    const size = Math.ceil(height / rowHeight) + 2 * OVERSCAN + 1
    const resized = pool.length < size
    if (resized) {
      for (const line of pool) line.hide()
      while (pool.length < size) {
        const line = new RowElement(element.ownerDocument, `${id}-${pool.length}`)
        line.element.style.display = 'none'
        pool.push(line)
        rowsElement.append(line.element)
      }
    }
    // On native scroll the browser already moves the overlapping rows.
    const delta = !resized && !isFresh && !stale.length && first <= this.last && last >= this.first
    const from = delta && first >= this.first ? this.last + 1 : first
    const to = delta && last <= this.last ? this.first - 1 : last
    for (let row = from; row <= to; row++) {
      const line = pool[row % pool.length]!
      if (!isFresh && line.row === row && !stale.includes(row)) continue
      line.moveTo(row * rowHeight)
      line.draw(this, row)
      if (row === this.toolsRow) this.explain(row)
    }
    if (last - first + 1 < pool.length)
      for (const line of pool) if (line.row < first || line.row > last) line.hide()
    this.drawPins(isFresh)
    const { active } = form
    const described = active >= first && active <= last ? active % pool.length : NONE
    if (described !== this.described) {
      this.described = described
      mark(element, 'aria-activedescendant', described === NONE ? null : `${id}-${described}`)
    }
    if (isFresh || first !== this.first || last !== this.last) {
      this.first = first
      this.last = last
      this.host.drawn?.(first, last)
    }
    stale.length = 0
  }

  /** Makes room for all rows. What is above the visible ones cannot be more than there is. */
  private measure(): void {
    const { count } = this.form.rows
    if (count === this.listed) return
    this.listed = count
    this.rowsElement.style.height = `${count * this.rowHeight}px`
    this.top = this.fitted(this.top)
  }

  private fitted(top: number): number {
    const { form, height, rowHeight } = this
    return Math.max(0, Math.min(top, form.rows.count * rowHeight - height))
  }

  /** Where to go as soon as it is on the page. */
  startAt(top: number): void {
    this.top = top
    this.listed = -1
  }

  /** Goes to where it was, after it has come to the page again. */
  restoreScroll(): void {
    this.scrollTo(this.top)
    this.flush()
  }

  private scrollTo(top: number): void {
    this.measure()
    this.top = this.fitted(top)
    this.element.scrollTop = this.top
  }

  /** Keeps the groups around the first visible row in sight. */
  private drawPins(isFresh: boolean): void {
    const { form, pins, rowHeight, top } = this
    const { rows } = form
    let count = 0
    if (top > 0 && !form.isPaged)
      for (; count < MOST_PINS; count++) {
        let row = Math.floor(top / rowHeight) + count
        if (row >= rows.count || rows.depth[row]! <= count) break
        while (rows.depth[row]! > count) row = rows.parent[row]!
        let pin = pins[count]
        if (!pin) {
          pin = new RowElement(this.element.ownerDocument, `${this.id}-pin-${count}`)
          pins.push(pin)
          this.pinsElement.append(pin.element)
        }
        if (!isFresh && pin.row === row && !this.stale.includes(row)) continue
        pin.moveTo(count * rowHeight)
        pin.draw(this, row)
      }
    for (let at = count; at < pins.length; at++) pins[at]!.hide()
  }

  // Places

  /** The row under an element, or {@link NONE}. */
  rowOf(target: EventTarget | null): number {
    const element = (target as HTMLElement | null)?.closest?.<HTMLElement>('.form-row')
    if (!element) return NONE
    if (element.parentElement !== this.pinsElement && element.parentElement !== this.rowsElement)
      return NONE
    const line = (element as RowElement['element']).formLine
    if (!line) return NONE
    if (this.isRelisted) {
      // What the user has hit can be somewhere else by now.
      const { looks } = line
      this.flush()
      if (line.looks !== looks) return NONE
    }
    return line.row
  }

  isPin(target: EventTarget | null): boolean {
    return this.pinsElement.contains(target as Node | null)
  }

  isField(target: EventTarget | null): boolean {
    return !!(target as HTMLElement | null)?.closest?.('.form-field,.form-picker')
  }

  /** The place of a value on the screen. */
  rectOf(row: number): DOMRect {
    const line = this.pool[row % this.pool.length]
    return (line?.row === row ? line.value : this.element).getBoundingClientRect()
  }

  /** Where the line under what is wrong in a row starts, or null if the row is not there. */
  waveOf(row: number): { left: number; top: number; bottom: number } | null {
    const line = this.pool[row % this.pool.length]
    if (line?.row !== row) return null
    const { element, name, value } = line
    const underlined = element.classList.contains('form-wrong-name') ? name : value
    const { left, top, bottom } = underlined.getBoundingClientRect()
    return { left: left + parseFloat(getComputedStyle(underlined).paddingLeft), top, bottom }
  }

  /** Opens the menu of a row the same way as a click with the other mouse button. */
  openMenu(row: number, clientX: number, clientY: number): void {
    const line = this.pool[row % this.pool.length]
    if (line?.row !== row) return
    const init = { bubbles: true, cancelable: true, button: 2, clientX, clientY }
    line.element.dispatchEvent(new PointerEvent('contextmenu', init))
  }

  /** Scrolls as little as possible, and never leaves a row below the groups at the top. */
  show(row: number, isCentered = false): void {
    if (row === NONE) return
    const { element, rowHeight, form } = this
    const height = this.height || element.clientHeight
    if (!height) return
    const y = row * rowHeight
    const covered = form.isPaged ? 0 : Math.min(MOST_PINS, form.rows.depth[row]!) * rowHeight
    let { top } = this
    if (y - covered < top) top = isCentered ? y - height / 3 : y - covered
    else if (y + rowHeight > top + height)
      top = isCentered ? y - height / 3 : y + rowHeight - height
    else return
    this.scrollTo(top)
    this.flush()
  }

  focus(): void {
    this.element.focus({ preventScroll: true })
  }

  // The active row

  /** `keepsSelection` leaves a selection alone that the row is a part of. */
  activate(row: number, keepsSelection = false): void {
    const { form } = this
    this.isTabbing = false
    if (form.values.selectedCount && (!keepsSelection || !form.isSelected(row))) {
      form.values.clearSelection()
      this.invalidate()
    }
    this.anchor = row
    if (row === form.active) return
    // Only these two look different.
    if (form.active !== NONE) this.invalidate(form.active)
    if (row === NONE) this.invalidate()
    else this.invalidate(row)
    form.activate(row)
    this.host.moved?.()
  }

  go(row: number): void {
    const { count } = this.form.rows
    if (!count) return
    const next = Math.max(0, Math.min(count - 1, row))
    this.activate(next)
    this.show(next)
  }

  /** Makes the selection reach to a row. */
  extend(row: number): void {
    const { form } = this
    const next = Math.max(0, Math.min(form.rows.count - 1, row))
    if (this.anchor === NONE) this.anchor = form.active === NONE ? next : form.active
    form.selectRange(this.anchor, next)
    form.activate(next)
    this.show(next)
    this.invalidate()
    this.host.moved?.()
  }

  /** Adds a row to the selection, or takes it out. */
  toggleSelected(row: number): void {
    const { form } = this
    const { rows, active } = form
    if (rows.kind[row] !== FIELD) return
    if (!form.values.selectedCount && active !== NONE && rows.kind[active] === FIELD)
      form.values.setSelected(rows.entry[active]!, true)
    const entry = rows.entry[row]!
    form.values.setSelected(entry, !form.values.isMarked(entry))
    form.activate(row)
    this.anchor = row
    this.invalidate()
    this.host.moved?.()
  }

  reveal(entry: number): void {
    this.field.finish(true)
    const row = this.form.reveal(entry)
    this.show(row, true)
    this.invalidate()
    this.host.moved?.()
  }

  /**
   * Shows the group around the root as well, and leaves what is on the screen where it is. Returns the
   * row that the old root has now.
   */
  widen(): number {
    this.field.finish(true)
    const { form, rowHeight } = this
    const { root } = form
    if (!form.widen()) return 0
    // A row with several numbers has none for each of them.
    const row = Math.max(0, form.rows.of(root))
    this.scrollTo(this.top + row * rowHeight)
    this.invalidate()
    return row
  }

  // Pages

  enter(entry: number): void {
    const { form } = this
    this.field.finish(true)
    this.scrolls.set(form.pagePointer, this.top)
    form.enter(entry)
    this.turned(0, 1)
  }

  leave(): boolean {
    const { form } = this
    this.field.finish(true)
    if (!form.leave()) return false
    this.turned(this.scrolls.get(form.pagePointer) ?? 0, -1)
    this.show(form.active)
    return true
  }

  /** Another page has come in from one side. */
  private turned(top: number, direction: number): void {
    this.scrollTo(top)
    this.flush()
    this.host.moved?.()
    const isStill = this.element.ownerDocument.defaultView?.matchMedia?.(
      '(prefers-reduced-motion: reduce)'
    ).matches
    if (!isStill)
      this.rowsElement.animate?.(
        [{ transform: `translateX(${direction * 32}px)`, opacity: 0.3 }, { transform: 'none' }],
        { duration: 160, easing: 'cubic-bezier(.2,.8,.3,1)' }
      )
  }

  /** Rows for a finger, and one group at a time where there is no room for a tree. */
  setLayout(isTouch: boolean, isPaged: boolean): void {
    this.isTouch = isTouch
    this.rowHeight = isTouch ? TOUCH_ROW : ROW
    this.listed = -1
    this.element.classList.toggle('form-touch', isTouch)
    this.element.classList.toggle('form-paged', isPaged)
    this.form.setPaged(isPaged)
    this.invalidate()
  }

  /** What can be edited or is shown has changed as a whole. */
  refresh(): void {
    this.field.finish(true)
    this.form.relist()
  }

  setShowsKeys(showsKeys: boolean): void {
    this.showsKeys = showsKeys
    this.invalidate()
  }

  setNameShare(share: number): void {
    this.element.style.setProperty('--form-name', `${(share * 100).toFixed(2)}%`)
  }

  // Adding

  /** Adds an item to a list right away, and lets the user choose what comes into a group. */
  add(owner: number): void {
    const { form, picker } = this
    this.field.finish(true)
    if (!form.canAdd(owner)) return
    const { tape } = form
    if (tape.kind(owner) !== OBJECT) {
      form.addMember(owner, null, form.itemStarter(owner))
      this.added()
      return
    }
    const candidates = form.candidates(owner)
    const shape = form.values.shapeAt(owner)?.schema ?? null
    const row = form.rows.of(owner)
    const pointer = tape.pointer(owner)
    const isFree = !shape || !!shape.dynamic || !shape.properties.length
    if (row !== NONE) this.show(row)
    picker.open(
      {
        label: isFree ? 'Find or name a setting' : 'Find a setting',
        anchor: row === NONE ? topOf(this.element) : this.rectOf(row),
        isSheet: this.isTouch,
        checkOther: isFree ? form.checkSettingName(owner, shape) : undefined,
        choose: (item, text) => {
          const candidate = item?.value as Candidate | undefined
          // An edit from somewhere else can have moved the group.
          const at = tape.find(pointer)
          const schema = candidate ? candidate.schema : (shape?.dynamic?.schema ?? null)
          if (form.addSetting(at, candidate?.name ?? text, schema, isFree)) this.added()
          else this.focus()
        },
        cancel: () => this.focus()
      },
      candidates.map(candidate => {
        const { name, schema } = candidate
        return {
          label: schema?.title || humanizeKey(name),
          detail: name,
          description: schema?.description,
          value: candidate
        }
      })
    )
  }

  /** Goes on with the value of what is new, if there is something to type. */
  private added(): void {
    const { form } = this
    this.show(form.active)
    this.flush()
    this.host.moved?.()
    if (form.active === NONE || form.isGroupLike(form.active)) this.focus()
    else if (form.control(form.active) === TOGGLE || !this.field.start(form.active)) this.focus()
  }

  // Events

  private readonly onHover = (event: PointerEvent): void => {
    if (event.pointerType === 'touch' || event.buttons) return
    if (this.tools.contains(event.target as Node)) return
    const row = this.isPin(event.target) ? NONE : this.rowOf(event.target)
    const { form, tools } = this
    if (row === this.toolsRow && !tools.hidden) return
    clearTimeout(this.hint)
    const isShown = row !== NONE && form.rows.kind[row] === FIELD
    if (tools.hidden === isShown) tools.hidden = !isShown
    if (!isShown) return
    this.toolsRow = row
    tools.style.transform = `translateY(${row * this.rowHeight}px)`
    const canAdd = form.hasMembers(row) && form.canAdd(form.rows.entry[row]!, 1, row)
    if (this.addButton.hidden === canAdd) this.addButton.hidden = !canAdd
    this.explain(row)
  }

  /** Says what a row is about, once the pointer has stayed there for a moment. */
  private explain(row: number): void {
    clearTimeout(this.hint)
    this.hint = window.setTimeout(() => {
      const { form, tools } = this
      if (tools.hidden || row !== this.toolsRow || form.rows.kind[row] !== FIELD) return
      const line = this.pool[row % this.pool.length]
      // Together with a problem, the application says it.
      if (line?.row !== row || form.severityOf(row)) return
      const { name, description } = this.meaningOf(row)
      line.name.title = description ? `${name}\n${description}` : name
    }, 150)
  }

  /** The name of a setting that the row doesn't show, and what it does. */
  meaningOf(row: number): { name: string; description: string } {
    const { form } = this
    const name = this.showsKeys ? form.label(row) : form.nameOf(row)
    return { name, description: form.schemaOf(row)?.description ?? '' }
  }

  private onCopy(event: ClipboardEvent, isCut: boolean): void {
    if (this.isField(event.target)) return
    const text = this.form.copy(isCut)
    if (text === null) return
    event.clipboardData?.setData('text/plain', text)
    event.preventDefault()
    if (isCut) this.form.remove()
  }

  private readonly onKey = (event: KeyboardEvent): void => {
    if (event.defaultPrevented || event.isComposing || this.isField(event.target)) return
    if (this.handleKey(event)) {
      event.preventDefault()
      event.stopPropagation()
    }
  }

  private handleKey(event: KeyboardEvent): boolean {
    const { form, host } = this
    const { active, rows } = form
    const { key, shiftKey } = event
    const isMod = event.metaKey || event.ctrlKey
    if (key === 'Tab' && this.isTabbing && !isMod) {
      this.field.goOn(shiftKey ? -1 : 1)
      return true
    }
    const page = Math.max(1, Math.floor(this.height / this.rowHeight) - 1)
    if (shiftKey && !isMod && !event.altKey) {
      const to =
        key === 'ArrowDown'
          ? active + 1
          : key === 'ArrowUp'
            ? active - 1
            : key === 'PageDown'
              ? active + page
              : key === 'PageUp'
                ? active - page
                : key === 'Home'
                  ? 0
                  : key === 'End'
                    ? rows.count - 1
                    : null
      if (to !== null) {
        this.extend(to)
        return true
      }
    }
    if (isMod && key === 'a') {
      this.selectSiblings()
      return true
    }
    const command = (host.commandForKey ?? commandForKey)(event)
    if (command) return run(this, command)
    if (isMod || event.altKey) return false
    switch (key) {
      case 'PageDown':
        this.go(active + page)
        return true
      case 'PageUp':
        this.go(active - page)
        return true
      case ' ':
        if (active === NONE) return false
        if (rows.kind[active] !== PROBLEM && form.control(active) === TOGGLE) {
          if (form.isEditable(active)) toggle(this, active)
        } else use(this, active)
        return true
      case 'ContextMenu': {
        const { left, bottom } = this.rectOf(active)
        if (active !== NONE) this.openMenu(active, left, bottom)
        return true
      }
      case 'Escape':
        if (!form.values.selectedCount) return form.isPaged && this.leave()
        form.values.clearSelection()
        this.invalidate()
        return true
    }
    // Typing on a value replaces it.
    if (key.length !== 1 || active === NONE || rows.kind[active] === PROBLEM) return false
    return this.field.start(active, 0, key)
  }

  /** Everything around the active row, and then everything around that. */
  private selectSiblings(): void {
    const { form } = this
    const { rows, tape, active } = form
    let owner = active === NONE ? form.root : form.ownerOf(active)
    if (owner === NONE || tape.kind(owner) > ARRAY) return
    const isWhole = (group: number) => {
      for (let at = group + 1; at < tape.after(group); at = tape.after(at))
        if (!form.values.isMarked(at)) return false
      return true
    }
    while (owner !== form.root && isWhole(owner)) owner = tape.parent(owner)
    form.values.clearSelection()
    for (let at = owner + 1; at < tape.after(owner); at = tape.after(at))
      form.values.setSelected(at, true)
    if (active === NONE && rows.count) form.activate(0)
    this.invalidate()
    this.host.moved?.()
  }

  /** What a click on a row does, which is the same for a finger. */
  click(event: MouseEvent, row: number): void {
    const { form } = this
    const { target } = event
    if (row === NONE) return
    if (this.isPin(target)) {
      this.activate(row)
      this.show(row)
      return
    }
    if (event.shiftKey) return this.extend(row)
    if (event.metaKey || event.ctrlKey) return this.toggleSelected(row)
    if (
      form.rows.kind[row] === COMMENT ||
      (target as HTMLElement).classList.contains('form-annotation')
    ) {
      this.activate(row)
      if ((target as HTMLElement).closest('.form-restore > .form-value')) run(this, 'toggleComment')
      else this.field.comment(row)
      return
    }
    const isValue = !!(target as HTMLElement).closest('.form-value')
    this.activate(row, isValue)
    const part = Number((target as HTMLElement).closest<HTMLElement>('[data-part]')?.dataset.part)
    const kind = form.rows.kind[row]
    const isGroup = kind !== PROBLEM && form.isGroupLike(row)
    if (isValue || (isGroup && kind !== ABSENT) || (this.isTouch && kind !== PROBLEM))
      use(this, row, part || 0, isSwatch(event))
  }
}

/** The colored square at the start of a color. */
const isSwatch = ({ target, clientX }: MouseEvent) =>
  clientX < (target as HTMLElement).getBoundingClientRect().left + 28

function topOf(element: HTMLElement): DOMRect {
  const { left, top, width } = element.getBoundingClientRect()
  return new DOMRect(left + 8, top, width - 16, 4)
}
