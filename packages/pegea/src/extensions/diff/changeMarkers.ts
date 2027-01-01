import { gitChanges } from '../overviewSources'
import { register } from '../../features/register'
import { VisibleMarks } from '../../features/visibleMarks'
import { MarkBuffer, MarkSet } from '../../marks/markSet'
import { mainRange, singleSelection } from '../../model/selection'
import type { BlockHandle } from '../../view/blocks'
import type { EditorView } from '../../view/editorView'
import { defineColorMark, markStyle } from '../../view/palette'
import { InlinePanel, panelButton } from '../inlinePanel'
import type { ChangeKind, LineChange, LineChanges } from './lineChanges'
import { installDiffStyle, RemovedLines } from './removedLines'
import { changedWords } from './words'

const STRIPES: Record<ChangeKind, number> = {
  added: defineColorMark('stripe', 'added'),
  modified: defineColorMark('stripe', 'modified'),
  deleted: defineColorMark('seam', 'deleted')
}
export const INSERTED = defineColorMark('line', 'inserted')
export const INSERTED_TEXT = defineColorMark('text', 'inserted-text')

const KIND_NAMES: Record<ChangeKind, string> = {
  added: 'Added',
  modified: 'Modified',
  deleted: 'Removed'
}
/** The marks are thin, and as thick as this below the pointer. */
const POINTED_SIZE = 6
const MOST_REMOVED_LINES = 200
/** The words are compared again with every key, so not in longer changes. */
const LONGEST_COMPARED = 5000

const icon = (path: string) =>
  `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="${path}"/></svg>`
/** Lucide icons (ISC). */
const ICONS = {
  previous: icon('m5 12 7-7 7 7M12 19V5'),
  next: icon('M12 5v14m7-7-7 7-7-7'),
  revert: icon('M9 14 4 9l5-5M4 9h10.5a5.5 5.5 0 0 1 0 11H11'),
  close: icon('M18 6 6 18M6 6l12 12')
}

/** Marks the lines that changed since another version, and shows what a change replaced. */
export class ChangeMarkers {
  readonly #stripes: VisibleMarks
  readonly #insertedMarks = new MarkSet()
  readonly #inserted = new MarkBuffer()
  #card: ChangeCard | undefined
  /** Index of the change whose mark is below the pointer, or -1. */
  #pointed = -1
  readonly #listening = new AbortController()
  readonly #cleanups: (() => void)[]

  constructor(
    private readonly view: EditorView,
    readonly changes: LineChanges
  ) {
    installDiffStyle()
    gitChanges.set(view, changes)
    this.#stripes = new VisibleMarks(view, (from, to, found) => this.#collect(from, to, found))
    const { signal } = this.#listening
    for (const type of ['pointermove', 'pointerleave'] as const)
      view.canvas.addEventListener(type, event => this.#point(event), { signal })
    this.#cleanups = [
      view.showMarks(this.#insertedMarks),
      changes.subscribe(() => this.#update()),
      register(view.keyHandlers, event => this.#handleKey(event)),
      register(view.gutterHandlers, (_line, _part, event) => this.#toggle(this.#indexBelow(event))),
      register(view.boxPainters, () => this.#paintPointed()),
      () => this.#stripes.dispose()
    ]
    this.#update()
  }

  dispose(): void {
    this.show(-1)
    this.#listening.abort()
    this.view.canvas.style.cursor = ''
    gitChanges.delete(this.view)
    for (const cleanup of this.#cleanups) cleanup()
  }

  get #caretLine(): number {
    const { text, selection } = this.view.model
    return text.lineAt(mainRange(selection).head)
  }

  /** Index of the change that the caret is in, or -1. */
  get currentIndex(): number {
    return this.changes.indexAt(this.#caretLine)
  }

  /** Index of the change whose old lines are shown, or -1. */
  get shownIndex(): number {
    return this.#card ? this.changes.indexAt(this.#card.line) : -1
  }

  /** Shows the old lines of a change, or none with -1. */
  show(index: number): void {
    this.#card?.remove()
    this.#card = undefined
    if (index >= 0) this.#card = new ChangeCard(this.view, this, this.changes.at(index))
    this.#update()
  }

  /** Goes to another change, from the one that is shown or else from the caret. */
  go(direction: -1 | 1): boolean {
    const { changes, view } = this
    if (!changes.length) return false
    const { text } = view.model
    const shown = this.shownIndex
    let index = shown + direction
    if (shown < 0) {
      const line = this.#caretLine
      index = changes.indexFrom(line)
      if (direction < 0) index--
      else if (index < changes.length && changes.at(index).from <= line) index++
    }
    index = (index + changes.length) % changes.length
    const { from } = changes.at(index)
    const position = from < text.lines ? text.lineStart(from) : text.length
    view.model.select(singleSelection(position))
    view.reveal(position)
    if (shown >= 0) this.show(index)
    return true
  }

  toggle(): boolean {
    return this.#toggle(this.currentIndex)
  }

  #toggle(index: number): boolean {
    if (index < 0) return false
    this.show(index === this.shownIndex ? -1 : index)
    return true
  }

  /** Takes a change back, in one step that can be undone. */
  revert(index = this.currentIndex): boolean {
    const { model, options } = this.view
    const change = options.readOnly ? null : this.changes.revert(index)
    return !!change && model.edit({ changes: [change] })
  }

  /** Index of the change whose mark is below the pointer, or -1. */
  #indexBelow({ clientX, clientY }: MouseEvent): number {
    const { view, changes } = this
    const part = view.gutterPartAt(clientX)
    // The room up to the numbers belongs to the marks as well, unless something else is there.
    if (part !== 'stripe' && (part !== 'icon' || view.gutterHint)) return -1
    const indexAt = (y: number) =>
      changes.indexAt(view.model.text.lineAt(view.positionAt(clientX, y)))
    const index = indexAt(clientY)
    if (index >= 0) return index
    // The mark of removed lines is on the edge between two lines, so half of it is in the upper one.
    const next = indexAt(clientY + view.lineHeight / 2)
    return next >= 0 && changes.at(next).kind === 'deleted' ? next : -1
  }

  #point(event: PointerEvent): void {
    const index = event.type === 'pointerleave' ? -1 : this.#indexBelow(event)
    if (index === this.#pointed) return
    this.#pointed = index
    this.view.canvas.style.cursor = index < 0 ? '' : 'pointer'
    this.view.requestRender()
  }

  #paintPointed(): void {
    const { view, changes } = this
    const index = this.#pointed
    if (index < 0 || index >= changes.length) return
    const { from, to, kind } = changes.at(index)
    const { layout, icons, vertical } = view
    const top = layout.topOf(from)
    // Removed lines have no height of their own.
    const height = layout.topOf(to) - top
    icons.place(
      markStyle(STRIPES[kind]).paint,
      0,
      top - vertical.base - (height ? 0 : POINTED_SIZE / 2),
      POINTED_SIZE,
      height || POINTED_SIZE
    )
  }

  #handleKey(event: KeyboardEvent): boolean {
    if (event.key === 'F5' && event.altKey && !event.ctrlKey && !event.metaKey)
      return this.go(event.shiftKey ? -1 : 1)
    if (event.key !== 'Escape' || !this.#card) return false
    this.show(-1)
    return true
  }

  #update(): void {
    this.view.requestRender()
    this.#stripes.refresh()
    const inserted = this.#inserted
    const insertedMarks = this.#insertedMarks
    const card = this.#card
    inserted.clear()
    if (card) {
      const index = this.shownIndex
      if (index < 0) return this.show(-1)
      card.update(index, inserted)
    } else if (!insertedMarks.length) return
    insertedMarks.replace(0, Infinity, inserted)
  }

  #collect(from: number, to: number, found: MarkBuffer): void {
    const { changes } = this
    const { text } = this.view.model
    const last = text.lineAt(to)
    for (let index = changes.indexFrom(text.lineAt(from)); index < changes.length; index++) {
      const change = changes.at(index)
      if (change.from > last && change.from < text.lines) return
      const start = change.from < text.lines ? text.lineStart(change.from) : text.length
      const end = change.from < change.to ? text.lineEnd(change.to - 1) : start
      found.push(start, end, STRIPES[change.kind])
    }
  }
}

/** The lines that a change replaced, above those that are there now. */
class ChangeCard {
  readonly #panel = new InlinePanel()
  #block: BlockHandle | undefined
  #isAtEnd = false
  #removed: RemovedLines | undefined
  #described = ''

  constructor(
    private readonly view: EditorView,
    private readonly markers: ChangeMarkers,
    change: LineChange
  ) {
    this.#panel.element.setAttribute('role', 'region')
    this.#place(change)
  }

  get line(): number {
    return this.#block!.line
  }

  remove(): void {
    this.#block?.remove()
  }

  update(index: number, inserted: MarkBuffer): void {
    const { changes } = this.markers
    const change = changes.at(index)
    const { oldFrom, oldTo, from, to, kind } = change
    const { text, language } = this.view.model
    const base = changes.base!
    if (this.#isAtEnd !== from >= text.lines || (!this.#isAtEnd && from !== this.line))
      this.#place(change)
    this.#describe(change, index)
    const removed = this.#removed
    if (removed?.base !== base || removed.from !== oldFrom || removed.to !== oldTo) {
      removed?.element.remove()
      this.#removed = undefined
      if (oldFrom < oldTo) {
        this.#removed = new RemovedLines(base, oldFrom, oldTo, language, MOST_REMOVED_LINES)
        this.#panel.card.append(this.#removed.element)
      }
    }
    if (from === to) return
    const start = text.lineStart(from)
    const end = text.lineEnd(to - 1)
    inserted.push(start, end, INSERTED)
    if (kind !== 'modified') return
    const words = changedWords(change, base, text, LONGEST_COMPARED)
    this.#removed!.mark(words.removed)
    for (let at = 0; at < words.added.length; at += 2)
      inserted.push(start + words.added[at]!, start + words.added[at + 1]!, INSERTED_TEXT)
  }

  #place({ from }: LineChange): void {
    const { lines } = this.view.model.text
    this.#block?.remove()
    this.#isAtEnd = from >= lines
    this.#block = this.view.addBlock(Math.min(from, lines - 1), !this.#isAtEnd, this.#panel.element)
  }

  #describe({ kind, oldFrom, oldTo, from, to }: LineChange, index: number): void {
    const { markers, view } = this
    const { element, header, actions } = this.#panel
    const { length } = markers.changes
    const isReadOnly = !!view.options.readOnly
    const described = [kind, index, length, to - from, oldTo - oldFrom, isReadOnly].join()
    if (described === this.#described) return
    this.#described = described
    const position = `${index + 1} of ${length}`
    element.setAttribute('aria-label', `Change ${position}`)
    actions.replaceChildren()
    if (length > 1)
      actions.append(
        panelButton(ICONS.previous, 'Previous change', () => markers.go(-1)),
        panelButton(ICONS.next, 'Next change', () => markers.go(1))
      )
    if (!isReadOnly)
      actions.append(
        panelButton(ICONS.revert, 'Revert', () => {
          markers.revert(markers.shownIndex)
          view.focus()
        })
      )
    actions.append(
      panelButton(ICONS.close, 'Close', () => {
        markers.show(-1)
        view.focus()
      })
    )
    header.replaceChildren(
      label(KIND_NAMES[kind], kind, 'salp-code-change-kind'),
      label(position),
      ...(to > from ? [label(`+${to - from}`, 'added')] : []),
      ...(oldTo > oldFrom ? [label(`−${oldTo - oldFrom}`, 'deleted')] : []),
      actions
    )
  }
}

function label(text: string, color?: ChangeKind, className = ''): HTMLElement {
  const element = document.createElement('span')
  element.className = className
  if (color) element.style.color = `var(--salp-code-${color})`
  element.textContent = text
  return element
}
