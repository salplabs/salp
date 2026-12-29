import { gitChanges } from '../overviewSources'
import { VisibleMarks } from '../../features/visibleMarks'
import { MarkBuffer, MarkSet } from '../../marks/markSet'
import { mainRange, singleSelection } from '../../model/selection'
import type { BlockHandle } from '../../view/blocks'
import type { EditorView } from '../../view/editorView'
import { defineColor, defineMark, markValue, paintOf } from '../../view/palette'
import type { ChangeKind, LineChange, LineChanges } from './lineChanges'
import { installDiffStyle, RemovedLines } from './removedLines'
import { changedWords } from './words'

const define = (name: string, place: 'stripe' | 'seam' | 'line' | 'text') =>
  markValue(defineMark({ place, paint: paintOf(defineColor(name)) }), 0)
const STRIPES: Record<ChangeKind, number> = {
  added: define('added', 'stripe'),
  modified: define('modified', 'stripe'),
  deleted: define('deleted', 'seam')
}
export const INSERTED = define('inserted', 'line')
export const INSERTED_TEXT = define('inserted-text', 'text')

const KIND_NAMES: Record<ChangeKind, string> = {
  added: 'Added',
  modified: 'Modified',
  deleted: 'Removed'
}
const MOST_REMOVED_LINES = 200
/** The words are compared again with every key, so not in longer changes. */
const LONGEST_COMPARED = 5000

/** Lucide icons (ISC). */
const ICONS = {
  previous: 'm5 12 7-7 7 7M12 19V5',
  next: 'M12 5v14m7-7-7 7-7-7',
  revert: 'M9 14 4 9l5-5M4 9h10.5a5.5 5.5 0 0 1 0 11H11',
  close: 'M18 6 6 18M6 6l12 12'
}

/** Marks the lines that changed since another version, and shows what a change replaced. */
export class ChangeMarkers {
  private readonly stripes: VisibleMarks
  private readonly insertedMarks = new MarkSet()
  private readonly inserted = new MarkBuffer()
  private card: ChangeCard | undefined
  private readonly cleanups: (() => void)[]

  constructor(
    private readonly view: EditorView,
    readonly changes: LineChanges
  ) {
    installDiffStyle()
    gitChanges.set(view, changes)
    this.stripes = new VisibleMarks(view, (from, to, found) => this.collect(from, to, found))
    const onKey = (event: KeyboardEvent) => this.handleKey(event)
    view.keyHandlers.push(onKey)
    const onClick = (line: number, part: string) => {
      const index = part === 'stripe' ? changes.indexAt(line) : -1
      if (index >= 0) this.show(index === this.shownIndex ? -1 : index)
      return index >= 0
    }
    view.gutterHandlers.push(onClick)
    this.cleanups = [
      view.showMarks(this.insertedMarks),
      changes.subscribe(() => this.update()),
      () => view.keyHandlers.splice(view.keyHandlers.indexOf(onKey), 1),
      () => view.gutterHandlers.splice(view.gutterHandlers.indexOf(onClick), 1),
      () => this.stripes.dispose()
    ]
    this.update()
  }

  dispose(): void {
    this.show(-1)
    gitChanges.delete(this.view)
    for (const cleanup of this.cleanups) cleanup()
  }

  /** Index of the change that the caret is in, or -1. */
  get currentIndex(): number {
    const { text, selection } = this.view.model
    return this.changes.indexAt(text.lineAt(mainRange(selection).head))
  }

  /** Index of the change whose old lines are shown, or -1. */
  get shownIndex(): number {
    return this.card ? this.changes.indexAt(this.card.line) : -1
  }

  /** Shows the old lines of a change, or none with -1. */
  show(index: number): void {
    this.card?.remove()
    this.card = undefined
    if (index >= 0) this.card = new ChangeCard(this.view, this, this.changes.at(index))
    this.update()
  }

  /** Goes to another change, from the one that is shown or else from the caret. */
  go(direction: -1 | 1): boolean {
    const { changes, view } = this
    if (!changes.length) return false
    const { text, selection } = view.model
    const shown = this.shownIndex
    let index = shown + direction
    if (shown < 0) {
      const line = text.lineAt(mainRange(selection).head)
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
    const index = this.currentIndex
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

  private handleKey(event: KeyboardEvent): boolean {
    if (event.key === 'F5' && event.altKey && !event.ctrlKey && !event.metaKey)
      return this.go(event.shiftKey ? -1 : 1)
    if (event.key !== 'Escape' || !this.card) return false
    this.show(-1)
    return true
  }

  private update(): void {
    this.view.requestRender()
    this.stripes.refresh()
    const { inserted, insertedMarks, card } = this
    inserted.clear()
    if (card) {
      const index = this.shownIndex
      if (index < 0) return this.show(-1)
      card.update(index, inserted)
    } else if (!insertedMarks.length) return
    insertedMarks.replace(0, Infinity, inserted)
  }

  private collect(from: number, to: number, found: MarkBuffer): void {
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
  private readonly element = document.createElement('div')
  private readonly header = document.createElement('div')
  private readonly body = document.createElement('div')
  private block: BlockHandle | undefined
  private isAtEnd = false
  private removed: RemovedLines | undefined
  private described = ''

  constructor(
    private readonly view: EditorView,
    private readonly markers: ChangeMarkers,
    change: LineChange
  ) {
    this.element.className = 'salp-code-change'
    this.element.setAttribute('role', 'region')
    const card = document.createElement('div')
    card.className = 'salp-code-change-card'
    this.header.className = 'salp-code-change-header'
    card.append(this.header, this.body)
    this.element.append(card)
    this.place(change)
  }

  get line(): number {
    return this.block!.line
  }

  remove(): void {
    this.block?.remove()
  }

  update(index: number, inserted: MarkBuffer): void {
    const { changes } = this.markers
    const change = changes.at(index)
    const { oldFrom, oldTo, from, to, kind } = change
    const { text, language } = this.view.model
    const base = changes.base!
    if (this.isAtEnd !== from >= text.lines || (!this.isAtEnd && from !== this.line))
      this.place(change)
    this.describe(change, index)
    const { removed } = this
    if (oldFrom === oldTo) {
      if (removed) this.body.replaceChildren()
      this.removed = undefined
    } else if (removed?.from !== oldFrom || removed.to !== oldTo) {
      this.removed = new RemovedLines(base, oldFrom, oldTo, language, MOST_REMOVED_LINES)
      this.body.replaceChildren(this.removed.element)
    }
    if (from === to) return
    const start = text.lineStart(from)
    const end = text.lineEnd(to - 1)
    inserted.push(start, end, INSERTED)
    if (kind !== 'modified') return
    const oldStart = base.lineStart(oldFrom)
    const oldEnd = base.lineEnd(oldTo - 1)
    const isLong = Math.max(end - start, oldEnd - oldStart) > LONGEST_COMPARED
    const words = isLong
      ? { removed: [], added: [] }
      : changedWords(base.slice(oldStart, oldEnd), text.slice(start, end))
    this.removed!.mark(words.removed)
    for (let at = 0; at < words.added.length; at += 2)
      inserted.push(start + words.added[at]!, start + words.added[at + 1]!, INSERTED_TEXT)
  }

  private place({ from }: LineChange): void {
    const { lines } = this.view.model.text
    this.block?.remove()
    this.isAtEnd = from >= lines
    this.block = this.view.addBlock(Math.min(from, lines - 1), !this.isAtEnd, this.element)
  }

  private describe({ kind, oldFrom, oldTo, from, to }: LineChange, index: number): void {
    const { markers, header, view } = this
    const { length } = markers.changes
    const isReadOnly = !!view.options.readOnly
    const described = [kind, index, length, to - from, oldTo - oldFrom, isReadOnly].join()
    if (described === this.described) return
    this.described = described
    const position = `${index + 1} of ${length}`
    this.element.setAttribute('aria-label', `Change ${position}`)
    const actions = document.createElement('div')
    actions.className = 'salp-code-change-actions'
    const isOnly = length < 2
    actions.append(
      button('previous', 'Previous change', isOnly, () => markers.go(-1)),
      button('next', 'Next change', isOnly, () => markers.go(1)),
      button('revert', 'Revert', isReadOnly, () => {
        markers.revert(markers.shownIndex)
        view.focus()
      }),
      button('close', 'Close', false, () => {
        markers.show(-1)
        view.focus()
      })
    )
    header.replaceChildren(
      label(KIND_NAMES[kind], `--kind:var(--salp-code-${kind})`, 'salp-code-change-kind'),
      label(position),
      ...(to > from ? [label(`+${to - from}`, 'color:var(--salp-code-added)')] : []),
      ...(oldTo > oldFrom ? [label(`−${oldTo - oldFrom}`, 'color:var(--salp-code-deleted)')] : []),
      actions
    )
  }
}

function label(text: string, style = '', className = ''): HTMLElement {
  const element = document.createElement('span')
  element.className = className
  element.style.cssText = style
  element.textContent = text
  return element
}

function button(
  icon: keyof typeof ICONS,
  name: string,
  isDisabled: boolean,
  run: () => void
): HTMLElement {
  const element = document.createElement('button')
  element.type = 'button'
  element.title = name
  element.setAttribute('aria-label', name)
  element.disabled = isDisabled
  element.innerHTML = `<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="${ICONS[icon]}"/></svg>`
  // The text keeps the focus and its selection.
  element.addEventListener('mousedown', event => event.preventDefault())
  element.addEventListener('click', run)
  return element
}
