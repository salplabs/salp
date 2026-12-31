import { VisibleMarks } from '../../features/visibleMarks'
import { Split } from '../split'
import type { Language } from '../../language/language'
import { MarkBuffer, MarkSet } from '../../marks/markSet'
import { EditorDocument } from '../../model/document'
import { EditorModel } from '../../model/editorModel'
import { Text } from '../../text/text'
import type { BlockContent, BlockHandle } from '../../view/blocks'
import { part } from '../../view/element'
import { EditorView, type EditorViewOptions } from '../../view/editorView'
import { defineColor, defineMark, paintOf } from '../../view/palette'
import { installStyle } from '../../view/style'
import { INSERTED, INSERTED_TEXT } from './changeMarkers'
import { LineChanges, type LineChange } from './lineChanges'
import { changesBetween } from './lines'
import { installDiffStyle, RemovedLines } from './removedLines'
import { changedWords } from './words'

const ADDED = paintOf(defineColor('added'))
const PLUS = defineMark({ place: 'icon', icon: '+', paint: ADDED })
const HINT = { paint: paintOf(defineColor('link')), icon: '+' }

/** Unchanged lines that stay around each change, and how many have to be left to hide them. */
const MARGIN = 3
const FEWEST_HIDDEN = 4
/** A block has at most this many removed lines, so that long ones appear in parts. */
const LINES_PER_BLOCK = 50

export interface DiffViewOptions extends EditorViewOptions {
  readonly language: Language
  /** Lets the user comment on a line of the new text. Lines count from 1. */
  onComment?(line: number, text: string): void
}

const found = new MarkBuffer()

const CSS_TEXT = `
.salp-code-minus .salp-code-removed-line::before{
  content:'−';position:absolute;left:calc(4px - var(--gutter));color:var(--salp-code-deleted);user-select:none;-webkit-user-select:none
}
.salp-code-divider{
  display:block;width:100%;padding:4px 24px;border:0;border-block:1px solid var(--salp-code-guide);background:var(--salp-code-active-line);
  color:var(--salp-code-gutter);font:11px/16px system-ui,sans-serif;text-align:left;cursor:pointer
}
.salp-code-divider:hover{color:var(--salp-code-name)}
.salp-code-comment-form{padding:6px 16px 6px 0}
.salp-code-comment-form textarea{
  box-sizing:border-box;width:100%;max-width:640px;padding:8px 10px;border:1px solid var(--salp-code-guide-active);border-radius:8px;
  background:var(--salp-code-background);color:var(--salp-code-name);font:12px/18px system-ui,sans-serif;outline:none;resize:vertical
}
`

/** Of longer changes, only the lines are compared. */
const LONGEST_COMPARED = 20_000

/** Shows two versions of a text in one: the new one, with the lines it lost in between. */
export class DiffView {
  readonly view: EditorView
  split?: Split
  #timer = 0
  readonly #untrack: () => void
  readonly #shared: boolean
  readonly #changes: LineChanges
  /** Signs next to the lines that were added, and the words in them that differ. */
  readonly #visible: readonly VisibleMarks[]
  readonly #lines = new MarkBuffer()
  readonly #marks = new MarkSet()
  #blocks: BlockHandle[] = []
  #comment: BlockHandle | undefined
  /** Where the user opened unchanged lines, which stay open when the text changes. */
  readonly #opened = new MarkSet()

  constructor(
    parent: HTMLElement,
    private baseline: string,
    next: string | EditorDocument,
    private readonly options: DiffViewOptions
  ) {
    installDiffStyle()
    installStyle(CSS_TEXT)
    const document = typeof next === 'string' ? new EditorDocument(next, options.language) : next
    this.#shared = typeof next !== 'string'
    this.view = new EditorView(parent, new EditorModel(document), {
      wraps: true,
      folding: false,
      activeLine: false,
      indentGuides: false,
      label: 'Text comparison',
      ...options,
      readOnly: !this.#shared || !!options.readOnly
    })
    this.#changes = new LineChanges(document)
    this.#changes.base = Text.of(baseline, options.language)
    this.#visible = [
      this.#mark((change, first, last, text, buffer) => {
        for (let line = Math.max(first, change.from); line < change.to && line <= last; line++) {
          const start = text.lineStart(line)
          buffer.push(start, start, PLUS)
        }
      }),
      this.#mark((change, _first, _last, text, buffer) => {
        const { added } = changedWords(change, this.#changes.base!, text, LONGEST_COMPARED)
        const start = added.length && text.lineStart(change.from)
        for (let at = 0; at < added.length; at += 2)
          buffer.push(start + added[at]!, start + added[at + 1]!, INSERTED_TEXT)
      })
    ]
    this.view.showMarks(this.#marks)
    this.#untrack = document.track(this.#opened)
    if (this.#shared)
      this.#changes.subscribe(() => {
        clearTimeout(this.#timer)
        this.#timer = window.setTimeout(() => this.#show(), 160)
      })
    if (options.onComment) {
      this.view.gutterHint = HINT
      this.view.gutterHandlers.push(line => this.#openComment(line))
    }
    this.#show()
  }

  /** Marks changes, but only those that are close to the screen. */
  #mark(
    mark: (change: LineChange, first: number, last: number, text: Text, into: MarkBuffer) => void
  ): VisibleMarks {
    return new VisibleMarks(this.view, (from, to, into) => {
      const changes = this.#changes
      const { text } = this.view.model
      const first = text.lineAt(from)
      const last = text.lineAt(to)
      for (let index = changes.indexFrom(first); index < changes.length; index++) {
        const change = changes.at(index)
        if (change.from > last) break
        mark(change, first, last, text, into)
      }
    })
  }

  get old() {
    return this.baseline
  }

  sideBySide(enabled: boolean) {
    if (!!this.split === enabled) return
    this.split?.dispose()
    this.split = enabled ? new Split(this.view, this.#changes.base!) : undefined
    this.#show()
  }

  /** Changes both texts, without losing the selection and what is on the screen. */
  update(old: string, next: string): void {
    const { document } = this.view.model
    const { text } = document
    const isSameOld = old === this.old
    const changes = this.#shared ? [] : changesBetween(text, Text.of(next))
    if (isSameOld && !changes.length) return
    if (changes.length) document.edit({ changes, history: false })
    if (!isSameOld) {
      this.baseline = old
      this.#changes.base = Text.of(old, this.options.language)
      if (this.split) {
        this.split.dispose()
        this.split = new Split(this.view, this.#changes.base)
      }
    }
    this.#show()
  }

  dispose(): void {
    clearTimeout(this.#timer)
    this.#untrack()
    for (const marks of this.#visible) marks.dispose()
    this.split?.dispose()
    this.view.model.dispose()
    this.#changes.dispose()
    this.view.dispose()
  }

  #show(): void {
    clearTimeout(this.#timer)
    const { view, split } = this
    const changes = this.#changes
    const marks = this.#marks
    const lines = this.#lines
    split?.reset()
    const { text, language } = view.model
    const base = changes.base!
    lines.clear()
    const blocks: BlockContent[] = []
    view.unfoldAll()
    view.removeBlocks(this.#blocks)
    const isOpened = (from: number, to: number) => {
      found.clear()
      this.#opened.collect(text.lineStart(from), text.lineEnd(to - 1), found)
      return found.length > 0
    }
    let unchangedFrom = 0,
      offset = 0
    for (let index = 0; index <= changes.length; index++) {
      const change = index < changes.length ? changes.at(index) : undefined
      const first = unchangedFrom && unchangedFrom + MARGIN
      const last = change ? change.from - MARGIN : text.lines
      if (changes.length && last - first >= FEWEST_HIDDEN && !isOpened(first, last)) {
        const block = this.#hide(first, last)
        blocks.push(block)
        split?.hide(block.line + offset, last - block.line - 1, block)
      }
      if (!change) break
      const { oldFrom, oldTo, from, to } = change
      unchangedFrom = to
      offset = oldTo - to
      split?.change(oldFrom, oldTo, from, to, blocks)
      // A deleted file still has one empty line.
      if (from < to && text.length) lines.push(text.lineStart(from), text.lineEnd(to - 1), INSERTED)
      if (split || !base.length) continue
      const isAtEnd = from >= text.lines
      // Found once the first of the blocks is on the screen.
      let removedWords: readonly number[] | undefined
      for (let line = oldFrom; line < oldTo; line += LINES_PER_BLOCK) {
        const end = Math.min(oldTo, line + LINES_PER_BLOCK)
        blocks.push({
          line: Math.min(from, text.lines - 1),
          isAbove: !isAtEnd,
          height: (end - line) * view.lineHeight,
          render: () => {
            const removed = new RemovedLines(base, line, end, language)
            const skipped = base.lineStart(line) - base.lineStart(oldFrom)
            const length = base.lineEnd(end - 1) - base.lineStart(line)
            const own = (removedWords ??= changedWords(
              change,
              base,
              text,
              LONGEST_COMPARED
            ).removed).map(position => position - skipped)
            let from = 0
            while (own[from + 1]! <= 0) from += 2
            let to = from
            while (own[to]! < length) to += 2
            if (to > from) removed.mark(own.slice(from, to))
            removed.element.classList.add('salp-code-minus')
            removed.element.style.setProperty('--gutter', `${view.gutterWidth}px`)
            return removed.element
          }
        })
      }
    }
    for (const visible of this.#visible) visible.refresh()
    marks.replace(0, Infinity, lines)
    split?.finish()
    this.#blocks = view.addBlocks(blocks)
    view.requestRender()
  }

  /** Hides lines behind a button. The one above it stays, because it has to belong to one. */
  #hide(first: number, last: number): BlockContent {
    const { view } = this
    const line = Math.max(0, first - 1)
    const hidden = last - line - 1
    view.fold(line, hidden)
    return {
      line,
      isAbove: false,
      height: 26,
      render: () => {
        const button = document.createElement('button')
        button.type = 'button'
        button.className = 'salp-code-divider'
        button.textContent = `⋯ ${hidden} unchanged ${hidden === 1 ? 'line' : 'lines'}`
        button.addEventListener('click', () => {
          const at = view.model.text.lineStart(line + 1)
          found.clear()
          found.push(at, at, 0)
          this.#opened.replace(at, at + 1, found)
          this.#show()
        })
        return button
      }
    }
  }

  #openComment(line: number): boolean {
    const { view } = this
    this.#comment?.remove()
    const form = part('comment-form')
    const field = document.createElement('textarea')
    field.rows = 2
    field.placeholder = `Comment on line ${line + 1} · Enter adds it to the thread`
    field.setAttribute('aria-label', `Comment on line ${line + 1}`)
    const close = () => {
      this.#comment?.remove()
      this.#comment = undefined
      view.focus()
    }
    field.addEventListener('keydown', event => {
      event.stopPropagation()
      if (event.isComposing) return
      if (event.key === 'Escape') {
        event.preventDefault()
        close()
      } else if (event.key === 'Enter' && !event.shiftKey) {
        event.preventDefault()
        const text = field.value.trim()
        if (text) this.options.onComment?.(this.#comment!.line + 1, text)
        close()
      }
    })
    form.append(field)
    this.#comment = view.addBlock(line, false, form)
    view.flush()
    field.focus({ preventScroll: true })
    return true
  }
}
