import { mainRange, rangeFrom, rangeTo, type SelectionRange } from '../model/selection'
import type { Text } from '../text/text'
import type { EditorView } from './editorView'

/** How many characters around the selection the field has, and of a long one at both of its ends. */
const AROUND = 500
/** Nothing needs the text during a burst of keys. A screen reader waits about twice as long. */
const DELAY_MS = 50
/** How long a menu needs to find out what it is for. */
const MENU_MS = 500

/** What a browser changed in the field by itself. */
export interface FieldChange {
  readonly from: number
  readonly to: number
  readonly insert: string
  /** Where the caret is after it. */
  readonly caret: number
}

/**
 * A small text field that has the keyboard. Editable rows would have the browser look through all of
 * them with every key, to find out what it changes and where its own caret is.
 *
 * It holds the text around the selection for all that has to know it: IMEs, screen readers, menus
 * and whatever else of the system changes text. As the editor handles keys by itself, the field
 * follows a burst of keys only once there is a pause. A single key it follows in the same frame,
 * because moving it later would cost a frame of its own.
 */
export class InputField {
  readonly element = document.createElement('textarea')
  /** Whether the editor went on since the field was filled. */
  isStale = true
  /** The document that the field was filled from. */
  #source: Text | undefined
  /** What the field has, and the part that is selected. */
  #text = ''
  #start = 0
  #end = 0
  /** The selection in the document. */
  #from = 0
  #to = 0
  #staleUntil = 0
  #timer = 0

  constructor(private readonly view: EditorView) {
    const { element } = this
    element.className = 'pegea-input'
    element.wrap = 'off'
    element.tabIndex = 0
  }

  /** No pending input or text slice from the last document belongs to the new one. */
  open(): void {
    this.element.value = this.#text = ''
    this.#start = this.#end = this.#from = this.#to = 0
    this.#source = undefined
    this.isStale = true
  }

  /** Fills the field now, or during a burst after it. */
  invalidate(): void {
    const now = performance.now()
    const isBurst = now < this.#staleUntil
    this.isStale = true
    this.#staleUntil = now + DELAY_MS
    if (!isBurst && this.view.hasFocus) return this.fill()
    this.#timer ||= window.setTimeout(this.#fillWhenIdle, DELAY_MS)
  }

  readonly #fillWhenIdle = (): void => {
    this.#timer = 0
    if (!this.isStale || !this.view.hasFocus) return
    const rest = this.#staleUntil - performance.now()
    if (rest > 1) this.#timer = window.setTimeout(this.#fillWhenIdle, rest)
    else this.fill()
  }

  fill(): void {
    const { element } = this
    const { text, selection } = this.view.model
    const main = mainRange(selection)
    const from = (this.#from = rangeFrom(main))
    const to = (this.#to = rangeTo(main))
    const first = Math.max(text.lineStart(text.lineAt(from)), from - AROUND)
    const last = Math.min(text.lineEnd(text.lineAt(to)), to + AROUND)
    const content =
      to - from > AROUND * 2
        ? text.slice(first, from + AROUND) + text.slice(to - AROUND, last)
        : text.slice(first, last)
    this.isStale = false
    this.#source = text
    this.#start = from - first
    this.#end = content.length - (last - to)
    if (content !== this.#text) element.value = this.#text = content
    if (!this.#isUntouched)
      element.setSelectionRange(
        this.#start,
        this.#end,
        main.head < main.anchor ? 'backward' : 'forward'
      )
    this.place()
  }

  /** Menus and the candidates of an IME open next to the caret. */
  place(): void {
    const place = this.view.placeOf(mainRange(this.view.model.selection).head)
    const { style } = this.element
    style.pointerEvents = ''
    if (place) style.transform = `translate(${place.left}px,${place.top}px)`
  }

  /** Has the menu that is about to open belong to the field. */
  offerMenu(event: MouseEvent): void {
    // The page would take the focus away from the field.
    event.preventDefault()
    this.view.focus()
    this.view.flush()
    const { clientX, clientY } = event
    const { element } = this
    this.fill()
    const box = element.parentElement!.getBoundingClientRect()
    element.style.transform = `translate(${clientX - box.left - 2}px,${clientY - box.top - 2}px)`
    element.style.pointerEvents = 'auto'
    window.setTimeout(() => this.place(), MENU_MS)
  }

  get #isUntouched(): boolean {
    const { selectionStart, selectionEnd } = this.element
    return selectionStart === this.#start && selectionEnd === this.#end
  }

  /** What the browser selected in the field by itself. */
  get selected(): SelectionRange | 'all' | undefined {
    // What was selected to be replaced no longer is once that happened.
    if (this.#source !== this.view.model.text || this.#isUntouched) return undefined
    const { selectionStart: start, selectionEnd: end } = this.element
    if (!start && end > 0 && end === this.#text.length) return 'all'
    return { anchor: this.#positionOf(start), head: this.#positionOf(end) }
  }

  /** Reads what the browser changed by itself. */
  read(): FieldChange | undefined {
    const { value, selectionEnd: caret } = this.element
    const text = this.#text
    const oldStart = this.#start
    const oldEnd = this.#end
    if (value === text) return undefined
    let start = 0
    let end = 0
    // Whatever replaces a selection replaces all of it. The field may not have the middle.
    const isReplaced = oldEnd > oldStart
    const mostAfter = Math.min(
      value.length - caret,
      isReplaced ? text.length - oldEnd : text.length
    )
    while (end < mostAfter && value.at(-1 - end) === text.at(-1 - end)) end++
    const mostBefore = Math.min(isReplaced ? oldStart : text.length - end, value.length - end)
    while (start < mostBefore && value[start] === text[start]) start++
    const from = this.#positionOf(start)
    const to = this.#positionOf(text.length - end)
    this.#text = value
    this.#start = this.#end = caret
    this.#from = this.#to = from + caret - start
    return { from, to, insert: value.slice(start, value.length - end), caret: this.#from }
  }

  /** Moves along with a change from elsewhere while the browser goes on in the field. */
  shift(by: number): void {
    this.#from += by
    this.#to += by
  }

  #positionOf(offset: number): number {
    if (offset >= this.#end) return this.#to + offset - this.#end
    return this.#from + offset - this.#start
  }

  dispose(): void {
    clearTimeout(this.#timer)
    this.element.remove()
  }
}
