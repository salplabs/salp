import { NONE, OBJECT } from '@salpland/json-source/tape'
import {
  CHOICE,
  CODE,
  COLOR,
  GROUP,
  LIST,
  NOTHING,
  NUMBER,
  rangeOf,
  TEXT,
  TOGGLE,
  VECTOR
} from '../control'
import type { FormDocument } from '../formDocument'
import type { FormSchema } from '../formSchema'
import { lineOf, previewOf } from '../formText'
import { ABSENT, COMMENT, FIELD, PROBLEM } from '../rows'
import type { FormView } from './formView'

const CONTROLS: string[] = []
CONTROLS[GROUP] = 'form-group form-stacked'
CONTROLS[LIST] = 'form-list form-stacked'
CONTROLS[TOGGLE] = 'form-toggle'
CONTROLS[NUMBER] = 'form-number'
CONTROLS[TEXT] = 'form-text form-stacked'
CONTROLS[CHOICE] = 'form-choice form-stacked'
CONTROLS[CODE] = 'form-code form-stacked'
CONTROLS[COLOR] = 'form-color'
CONTROLS[VECTOR] = 'form-vector'
CONTROLS[NOTHING] = 'form-nothing'

/** One line on the screen. It shows one row after the other, and writes only what is different. */
export class RowElement {
  readonly element: HTMLElement & { formLine?: RowElement }
  readonly name: HTMLElement
  readonly value: HTMLElement
  row = NONE

  private annotation?: HTMLElement
  private readonly parts: HTMLElement[] = []
  private classes = ''
  private label = ''
  private text = ''
  private depth = 0
  private count = 0
  private style = ''
  private code: FormSchema | null = null
  private isVector = false
  private isOpen: boolean | null = null
  private checked: string | null = null
  private readonly nameText: Text
  private readonly valueText: Text
  private y = -1

  constructor(owner: Document, id: string) {
    this.element = owner.createElement('div')
    this.element.formLine = this
    this.element.id = id
    this.element.className = 'form-row'
    this.element.setAttribute('role', 'treeitem')
    this.element.setAttribute('aria-level', '1')
    this.name = owner.createElement('span')
    this.name.className = 'form-name'
    this.value = owner.createElement('span')
    this.value.className = 'form-value'
    // Text that stays only has to be measured again when it is different.
    this.nameText = owner.createTextNode('')
    this.valueText = owner.createTextNode('')
    this.name.append(this.nameText)
    this.value.append(this.valueText)
    this.element.append(this.name, this.value)
  }

  /** What somebody sees of it. */
  get looks(): string {
    return `${this.depth}\0${this.label}\0${this.text}`
  }

  hide(): void {
    if (this.row === NONE) return
    this.row = NONE
    this.y = -1
    this.element.style.display = 'none'
  }

  moveTo(y: number): void {
    if (y === this.y) return
    if (this.y < 0) this.element.style.display = ''
    this.y = y
    this.element.style.transform = `translateY(${y}px)`
  }

  draw({ form, host, showsKeys }: FormView, row: number): void {
    const { rows, tape } = form
    const { element } = this
    if (this.name.hasAttribute('title')) this.name.removeAttribute('title')
    this.row = row
    const kind = rows.kind[row]!
    const entry = rows.entry[row]!
    let classes = 'form-row'
    let label: string
    let text = ''
    let style = ''
    let count = 0
    let isOpen: boolean | null = null
    let code: FormSchema | null = null
    let checked: string | null = null
    let isVector = false
    if (kind === FIELD && rows.detail[row]! < 0) {
      if (!this.annotation) {
        this.annotation = element.ownerDocument.createElement('span')
        this.annotation.className = 'form-annotation'
        element.append(this.annotation)
      }
      this.annotation.hidden = false
      const note = form.commentLine(row)
      if (this.annotation.textContent !== note) this.annotation.textContent = note
      classes += ' form-annotated'
    } else if (this.annotation) this.annotation.hidden = true
    if (kind === COMMENT) {
      label = form.commentLine(row)
      classes += ' form-comment'
      if (
        rows.detail[row]! >= 0 &&
        /^\/[*/]\s*"/.test(label) &&
        form.tape.kind(rows.entry[row]!) === OBJECT &&
        form.isEditable(row)
      ) {
        text = 'Restore'
        classes += ' form-restore'
      } else classes += ' form-alone'
    } else if (kind === PROBLEM) {
      const issue = form.problems[rows.detail[row]!]!
      label = issue.message.replaceAll('`', '')
      text = form.fixesOf(row)[0]?.title.replaceAll('`', '') ?? ''
      classes += issue.severity === 'error' ? ' form-problem' : ' form-problem form-warning'
      if (!text) classes += ' form-alone'
    } else {
      const control = form.control(row)
      const schema = form.schemaOf(row)
      label = showsKeys && !form.isItem(row) ? form.nameOf(row) : form.label(row)
      classes += ` ${CONTROLS[control]}`
      if (form.isItem(row)) classes += ' form-item'
      if (schema?.deprecated) classes += ' form-deprecated'
      if (kind === ABSENT) {
        classes += ' form-absent'
        const usual = schema?.default
        text =
          control === GROUP || control === LIST
            ? 'Add'
            : usual === undefined || control === TOGGLE
              ? ''
              : typeof usual === 'string'
                ? usual
                : JSON.stringify(usual)
        if (control === TOGGLE && usual === true) classes += ' form-on'
      } else if (control === GROUP || control === LIST) {
        isOpen = form.showsMembers(row)
        if (isOpen) classes += ' form-open'
        else {
          const shape = form.shapeOf(entry, schema)
          text = previewOf(tape, entry, shape && form.shapes.of(shape))
          if (form.problems.length) count = form.problemsInside(entry)
        }
      } else if (control === VECTOR) isVector = true
      else {
        text = lineOf(tape, entry)
        if (control === TOGGLE) {
          if (text === 'true') classes += ' form-on'
          checked = text
          text = ''
        } else if (control === COLOR)
          style = `--swatch:${/^#[\da-f]+$/i.test(text) ? swatch(text) : '#0000'}`
        else if (control === NUMBER) {
          const { low, high, isBounded } = rangeOf(schema)
          if (isBounded) {
            classes += ' form-bar'
            style = `--fill:${Math.min(1, Math.max(0, (Number(text) - low) / (high - low))).toFixed(3)}`
          }
        } else if (control === NOTHING) text = 'Nothing'
        else if (control === CODE && host.paintCode) code = schema
      }
    }
    const isSelected = form.isSelected(row)
    if (isSelected) classes += ' form-selected'
    if (row === form.active) classes += ' form-active'
    if (classes !== this.classes) {
      this.classes = element.className = classes
      element.setAttribute('aria-selected', String(isSelected || row === form.active))
    }
    if (checked !== this.checked) {
      this.checked = checked
      if (checked === null) element.removeAttribute('aria-checked')
      else element.setAttribute('aria-checked', checked)
    }
    if (label !== this.label) this.nameText.data = this.label = label
    if (isVector) this.drawParts(form, entry)
    else if (this.isVector || text !== this.text || code !== this.code) {
      if (code) this.value.replaceChildren(host.paintCode!(text, code))
      else {
        if (this.isVector || this.code) this.value.replaceChildren(this.valueText)
        if (this.valueText.data !== text) this.valueText.data = text
      }
      this.text = text
      this.code = code
    }
    this.isVector = isVector
    if (style !== this.style) this.value.style.cssText = this.style = style
    const depth = rows.depth[row]!
    if (depth !== this.depth) {
      this.depth = depth
      element.style.setProperty('--depth', String(depth))
      element.setAttribute('aria-level', String(depth + 1))
    }
    if (isOpen !== this.isOpen) {
      this.isOpen = isOpen
      if (isOpen === null) element.removeAttribute('aria-expanded')
      else element.setAttribute('aria-expanded', String(isOpen))
    }
    if (count !== this.count) {
      this.count = count
      if (count) element.dataset.count = String(count)
      else delete element.dataset.count
    }
  }

  private drawParts(form: FormDocument, entry: number): void {
    const { tape } = form
    const { parts, value } = this
    const count = tape.childCount(entry)
    while (parts.length < count) {
      const part = value.ownerDocument.createElement('span')
      part.dataset.part = String(parts.length)
      parts.push(part)
    }
    // The spans of a code before it can be just as many.
    if (!this.isVector || value.childElementCount !== count)
      value.replaceChildren(...parts.slice(0, count))
    for (let at = 0; at < count; at++) {
      const text = lineOf(tape, entry + 1 + at)
      if (parts[at]!.textContent !== text) parts[at]!.textContent = text
    }
  }
}

/** Bedrock writes the opacity first, and CSS wants it last. */
function swatch(text: string): string {
  return text.length === 9 ? `#${text.slice(3)}${text.slice(1, 3)}` : text
}
