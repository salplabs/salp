import { evaluateNumberExpression } from '@salpland/editor-model/numberExpression'
import { NONE } from '@salpland/json-source/tape'
import {
  CHOICE,
  CODE,
  fitted,
  LIST,
  NOTHING,
  NUMBER,
  rangeOf,
  TEXT,
  TOGGLE,
  VECTOR
} from '../control'
import type { Place } from '../formDocument'
import type { FormOption } from '../formSchema'
import { ABSENT, FIELD } from '../rows'
import type { FormView } from './formView'
import type { PickerItem } from './picker'
import { make } from './style'

/** An editor for code that takes the place of the input. */
export interface CodeField {
  readonly text: string
  focus(): void
  dispose(): void
}

const wordOf = (value: unknown) => (typeof value === 'string' ? value : JSON.stringify(value))

const withoutReturns = (text: string) => text.replace(/\r\n?/g, '\n')

/** The only input of a form. It moves to the value that somebody edits. */
export class Field {
  readonly input: HTMLTextAreaElement
  /** The row that is edited, or {@link NONE}. */
  row = NONE

  private at: Place | null = null
  private part = 0
  private control = 0
  private isName = false
  /** Whether the comment of the row is edited instead of its value, and which kind it is. */
  private commentEdit: 'line' | 'block' | null = null
  /** The version of the text after the last step that was written, or {@link NONE}. */
  private written = NONE
  private isStepping = false
  private code: CodeField | null = null
  private readonly codeSlot: HTMLElement
  /** Only there once somebody picks a color, because it takes the browser milliseconds. */
  private color?: HTMLInputElement
  private group = Symbol()
  private before = ''
  /** Its lines end the way they do on Windows, which no input keeps. */
  private hasReturns = false
  private request = 0

  constructor(private readonly view: FormView) {
    const owner = view.element.ownerDocument
    this.input = make(owner, 'textarea', 'form-field')
    this.input.rows = 1
    this.input.hidden = true
    this.input.spellcheck = false
    this.input.autocapitalize = 'off'
    this.input.setAttribute('autocomplete', 'off')
    this.codeSlot = make(owner, 'div', 'form-field')
    this.codeSlot.hidden = true
    this.input.addEventListener('input', () => {
      this.input.removeAttribute('aria-invalid')
      if (view.picker.isOpen) view.picker.search(this.input.value)
    })
    this.input.addEventListener('blur', () => this.finish(true))
    this.input.addEventListener('keydown', event => {
      if (this.isOpen) this.onKey(event)
      event.stopPropagation()
    })
    this.codeSlot.addEventListener('focusout', event => {
      if (!this.codeSlot.contains(event.relatedTarget as Node | null)) this.finish(true)
    })
    this.codeSlot.addEventListener('keydown', event => {
      if (event.defaultPrevented) return
      if (event.key === 'Tab') {
        event.preventDefault()
        this.next(event.shiftKey ? -1 : 1)
      }
      event.stopPropagation()
    })
  }

  get isOpen(): boolean {
    return this.row !== NONE
  }

  get elements(): HTMLElement[] {
    return [this.input, this.codeSlot]
  }

  /** The body of the comment in a row, without its delimiters and the end of its line. */
  private bodyOf(row: number) {
    const { form } = this.view
    const index = row === NONE ? NONE : form.commentIndex(row)
    if (index === NONE) return null
    const { text } = form.document
    const from = form.comments!.start(index) + 2
    let to = form.comments!.end(index)
    const isBlock = text.slice(from - 2, from) === '/*'
    if (isBlock) to -= 2
    else if (text.slice(to - 1, to) === '\r') to--
    return { from, to, isBlock, body: text.slice(from, to) }
  }

  comment(row: number): void {
    this.finish(true)
    const { form } = this.view
    const found = this.bodyOf(row)
    if (!found || !form.isEditable(row)) return
    const { body, isBlock } = found
    this.open(row, false)
    this.commentEdit = isBlock ? 'block' : 'line'
    this.control = TEXT
    this.before = withoutReturns(body)
    // A comment of one line ends its new lines the way the file does.
    const { text } = form.document
    const end = text.lineEnd(0)
    this.hasReturns = body !== this.before || text.slice(Math.max(0, end - 1), end) === '\r'
    this.input.setAttribute('aria-label', 'Edit comment')
    this.input.inputMode = 'text'
    this.input.placeholder = 'Comment'
    this.reveal(this.before, false)
  }

  /** Edits the value of a row. `text` replaces what is there, as if somebody typed over it. */
  start(row: number, part = 0, text?: string): boolean {
    const { view } = this
    const { form } = view
    this.finish(true)
    if (row === NONE || form.rows.kind[row]! > ABSENT || !form.isEditable(row)) return false
    const control = form.control(row)
    if (control <= TOGGLE || control === NOTHING) return false
    this.open(row, false)
    this.control = control
    this.part = part
    const { rows, tape } = form
    const isAbsent = rows.kind[row] === ABSENT
    const schema = form.schemaOf(row)
    const value = isAbsent
      ? undefined
      : control === VECTOR
        ? tape.value(rows.entry[row]! + 1 + part)
        : form.value(row)
    const word = value === undefined || value === null ? '' : wordOf(value)
    this.before = withoutReturns(word)
    this.hasReturns = word !== this.before
    if (control === CODE && view.host.openCode && text === undefined) {
      this.codeSlot.hidden = false
      this.place()
      this.code = view.host.openCode(this.codeSlot, row, (isApplied, step) => {
        if (step) return this.next(step)
        this.finish(isApplied)
        view.focus()
      })
      if (this.code) {
        this.code.focus()
        return true
      }
      this.codeSlot.hidden = true
    }
    const { input } = this
    const isNumber = control === NUMBER || control === VECTOR
    input.inputMode = isNumber ? 'decimal' : 'text'
    input.enterKeyHint = 'done'
    input.placeholder = isAbsent && schema?.default !== undefined ? wordOf(schema.default) : ''
    input.setAttribute('aria-label', form.label(row))
    // A sheet takes the input in, so it has to be open before there is something to type into.
    if (control === CHOICE) this.choose(row, text)
    this.reveal(text ?? this.before, text === undefined)
    return true
  }

  /** The picker of the system changes the color while it is open, as one step for undo. */
  pickColor(row: number): void {
    const { view } = this
    const { form } = view
    this.finish(true)
    if (!this.color) {
      this.color = make(view.element.ownerDocument, 'input', 'form-color-input')
      this.color.type = 'color'
      this.color.tabIndex = -1
      this.color.setAttribute('aria-hidden', 'true')
      view.rowsElement.append(this.color)
    }
    const { color } = this
    view.activate(row, true)
    view.show(row)
    const text = String(form.value(row) ?? '')
    // Bedrock writes the opacity first, which the picker of the system does not know.
    const opacity = /^#[\da-f]{8}$/i.test(text) ? text.slice(1, 3) : ''
    color.value = /^#[\da-f]{6,8}$/i.test(text) ? `#${text.slice(-6)}` : '#ffffff'
    color.style.transform = `translateY(${row * view.rowHeight}px)`
    const group = Symbol()
    const at = form.placeAt(row)
    form.held = at.handle
    color.onchange = () => (form.held = NONE)
    color.oninput = () => {
      const row = form.rowAt(at)
      if (row !== NONE) form.commit(row, `#${opacity}${color.value.slice(1)}`, group)
    }
    color.click()
  }

  rename(row: number): void {
    const { form } = this.view
    this.finish(true)
    if (!form.hasName(row)) return
    if (!form.isRemovable(form.rows.entry[row]!)) return
    this.open(row, true)
    this.before = form.nameOf(row)
    this.input.inputMode = 'text'
    this.input.placeholder = ''
    this.input.setAttribute('aria-label', 'Name')
    this.reveal(this.before, true)
  }

  private open(row: number, isName: boolean): void {
    const { view } = this
    view.activate(row, true)
    view.show(row)
    this.row = row
    this.at = view.form.placeAt(row)
    view.form.held = this.at.name === null ? this.at.handle : NONE
    this.isName = isName
    this.group = Symbol()
    this.written = NONE
  }

  private reveal(text: string, isWhole: boolean): void {
    const { input } = this
    input.value = text
    input.hidden = false
    input.removeAttribute('aria-invalid')
    this.place()
    input.focus({ preventScroll: true })
    if (isWhole) input.select()
    else input.setSelectionRange(text.length, text.length)
  }

  /** Follows its row, wherever an edit moves it. */
  place(): void {
    if (!this.isOpen) return
    const { view, isName, control, part } = this
    const { form } = view
    const element = this.codeSlot.hidden ? this.input : this.codeSlot
    const { style } = element
    const isPaged = form.isPaged
    style.transform = `translateY(${this.row * view.rowHeight + 2}px)`
    if (this.commentEdit) {
      style.left = style.right = '8px'
      return
    }
    style.left = isName ? `${isPaged ? 8 : 18 + form.rows.depth[this.row]! * 14}px` : ''
    style.right = isName && !isPaged ? 'calc(100% - var(--form-name))' : ''
    if (isName || control !== VECTOR || isPaged) return
    const count = form.tape.childCount(form.rows.entry[this.row]!)
    const width = `(100% - var(--form-name) - 56px)/${count}`
    style.left = `calc(var(--form-name) + ${width}*${part})`
    style.right = `calc(56px + ${width}*${count - 1 - part})`
  }

  /** The form has listed its rows again. What is edited may be gone, or have become a group. */
  follow(): void {
    if (!this.isOpen) return
    const { form } = this.view
    const row = form.rowAt(this.at!)
    const isKnown = this.commentEdit
      ? this.isSameComment(this.bodyOf(row))
      : row !== NONE && (this.isName || form.control(row) > TOGGLE)
    const isPart = !this.isName && this.control === VECTOR
    if (!isKnown || (isPart && form.control(row) !== VECTOR)) {
      const { activeElement } = this.input.ownerDocument
      const hasFocus = activeElement === this.input || this.codeSlot.contains(activeElement)
      this.close()
      this.endSteps()
      // The next key must not do something to the row that has taken its place.
      if (hasFocus) {
        this.view.activate(NONE)
        this.view.focus()
      }
    } else {
      this.row = row
      this.place()
    }
  }

  /** Somebody else may have written another comment, or put one in its place. */
  private isSameComment(found: { readonly body: string } | null, before = this.before): boolean {
    return !!found && withoutReturns(found.body) === before
  }

  private choose(row: number, text?: string): void {
    const { view } = this
    const { form, picker, host } = view
    const schema = form.schemaOf(row)
    const items: PickerItem[] = []
    const known = new Set<string>()
    const add = ({ value, label, description }: FormOption, detail?: string) => {
      const word = wordOf(value)
      if (known.has(word)) return false
      known.add(word)
      items.push({ value, label: label || word, detail, description })
      return true
    }
    for (const option of schema?.options ?? []) add(option)
    for (const value of schema?.examples ?? []) add({ value }, 'Example')
    const request = ++this.request
    const now = form.value(row)
    picker.open(
      {
        label: form.label(row),
        anchor: view.rectOf(row),
        isSheet: view.isTouch,
        field: this.input,
        checkOther: () => null,
        choose: (item, typed) => {
          if (item) {
            const { row } = this
            this.close()
            form.commit(row, item.value, this.group)
          } else {
            this.input.value = typed
            this.finish(true)
          }
          view.focus()
        },
        cancel: () => {
          this.finish(false)
          view.focus()
        }
      },
      items,
      text ?? ''
    )
    picker.point(now)
    if (form.rows.kind[row] === ABSENT || !host.options) return
    void host.options(form.rows.entry[row]!).then(options => {
      if (request !== this.request || !picker.isOpen) return
      let isNew = false
      for (const option of options) isNew = add(option) || isNew
      if (!isNew) return
      picker.setItems([...items])
      picker.point(now)
    })
  }

  private onKey(event: KeyboardEvent): void {
    const { view, control } = this
    if (event.isComposing) return
    if (!this.isName && view.picker.onKey(event)) return event.preventDefault()
    const { key, shiftKey } = event
    if (key === 'Enter' && !(shiftKey && control !== NUMBER)) {
      event.preventDefault()
      if (!this.check()) return
      const { row, isName, text } = this
      const { form } = view
      this.finish(true)
      // Nothing to say about an absent setting still means that it is wanted.
      if (!isName && !text && form.rows.kind[row] === ABSENT) form.commitStarter(row)
      view.focus()
    } else if (key === 'Escape') {
      event.preventDefault()
      this.finish(false)
      view.focus()
    } else if (key === 'Tab') {
      event.preventDefault()
      if (this.check()) this.next(shiftKey ? -1 : 1)
    } else if ((key === 'ArrowUp' || key === 'ArrowDown') && !this.isName)
      if (control === NUMBER || control === VECTOR) {
        event.preventDefault()
        const size = shiftKey ? 10 : event.altKey ? 0.1 : 1
        this.step((key === 'ArrowUp' ? 1 : -1) * size)
      }
  }

  private step(count: number): void {
    const { form } = this.view
    const now = evaluateNumberExpression(this.input.value) ?? 0
    const range = rangeOf(this.control === VECTOR ? null : form.schemaOf(this.row), now)
    const next = fitted(now + range.step * count, range)
    this.input.value = String(next)
    this.input.select()
    if (!this.isStepping) this.view.host.gesture?.('start')
    this.isStepping = true
    const { version } = form.document
    this.write(next)
    if (form.document.version !== version) this.written = form.document.version
  }

  private get text(): string {
    return withoutReturns(this.code ? this.code.text : this.input.value)
  }

  /** What the text means, or undefined if it means nothing. */
  private read(): unknown {
    const { text, control, view, row } = this
    const { form } = view
    if (this.commentEdit && text.includes(this.commentEdit === 'block' ? '*/' : '\n'))
      return undefined
    if (control === NUMBER || control === VECTOR) {
      const number = evaluateNumberExpression(text)
      return number === null || !Number.isFinite(number) ? undefined : number
    }
    if (control === CHOICE) {
      const option = form.schemaOf(row)?.options.find(({ value }) => wordOf(value) === text.trim())
      if (option) return option.value
      if (form.typeOf(row) === 'number') return evaluateNumberExpression(text) ?? undefined
    }
    return this.hasReturns ? text.replaceAll('\n', '\r\n') : text
  }

  private check(): boolean {
    const { text, before, isName, view, input } = this
    if (text === before) return true
    const { form } = view
    const isFine = isName
      ? !!text.trim() &&
        form.tape.named(form.ownerOf(this.row), text.trim()) === NONE &&
        !text.includes('\n')
      : this.read() !== undefined
    if (!isFine) {
      input.setAttribute('aria-invalid', 'true')
      input.select()
    }
    return isFine
  }

  private write(value: unknown, row = this.row): void {
    const { form } = this.view
    if (this.control === VECTOR) form.commitPart(row, this.part, value as number, this.group)
    else form.commit(row, value, this.group)
  }

  /**
   * Leaves the field. A text that means nothing changes nothing. Returns whether steps that were
   * written already have been taken back.
   */
  finish(isApplied: boolean): boolean {
    if (!this.isOpen) return false
    const isTakenBack = this.leave(isApplied)
    this.endSteps()
    return isTakenBack
  }

  private leave(isApplied: boolean): boolean {
    const { text, before, isName, row, written, view, commentEdit } = this
    const { form } = view
    if (!isApplied) {
      this.close()
      // Undo would take back what somebody else has written since then.
      if (written !== form.document.version) return false
      form.undo()
      return true
    }
    const value = isName ? text.trim() : this.read()
    this.close()
    if (value === undefined || (text === before && written === NONE)) return false
    if (commentEdit) {
      const found = this.bodyOf(row)
      if (this.isSameComment(found, before) && form.isEditable(row)) {
        const { from, to } = found!
        form.apply([{ from, to, insert: form.document.text.create(value as string) }])
      }
    } else if (isName) form.rename(form.rows.entry[row]!, value as string)
    else this.write(value, row)
    return false
  }

  private endSteps(): void {
    if (this.isStepping) this.view.host.gesture?.('end')
    this.isStepping = false
  }

  private close(): void {
    this.request++
    this.row = NONE
    this.commentEdit = null
    this.at = null
    this.view.form.held = NONE
    this.view.picker.close()
    this.input.hidden = true
    if (this.input.parentElement !== this.view.rowsElement) this.view.rowsElement.append(this.input)
    this.code?.dispose()
    this.code = null
    this.codeSlot.hidden = true
    this.codeSlot.replaceChildren()
  }

  /** Goes on with the next value that has something to type. */
  next(direction: 1 | -1): void {
    const { control, part, row } = this
    const { form } = this.view
    if (control === VECTOR && !this.isName) {
      const count = form.tape.childCount(form.rows.entry[row]!)
      if (part + direction >= 0 && part + direction < count) {
        this.start(row, part + direction)
        return
      }
    }
    this.finish(true)
    this.goOn(direction)
  }

  /** Goes to the next value that has something to type from the active row on. */
  goOn(direction: 1 | -1): void {
    const { view } = this
    const { form } = view
    const { rows } = form
    for (let row = form.active + direction; row >= 0 && row < rows.count; row += direction) {
      if (rows.kind[row] !== FIELD || !form.isEditable(row)) continue
      const control = form.control(row)
      if (control <= LIST) continue
      const count = control === VECTOR ? form.tape.childCount(rows.entry[row]!) : 1
      if (this.start(row, direction < 0 ? count - 1 : 0)) return
      // A switch has nothing to type, but the space bar works on it.
      view.go(row)
      view.isTabbing = true
      break
    }
    view.focus()
  }
}
