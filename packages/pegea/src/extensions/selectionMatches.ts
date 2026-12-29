import { selectedText } from './overviewSources'
import type { MarkBuffer } from '../marks/markSet'
import type { Update } from '../model/document'
import { findText } from '../model/occurrences'
import { isCaret, mainRange, rangeFrom, rangeTo } from '../model/selection'
import type { EditorView } from '../view/editorView'
import { defineColor, defineMark, markValue, paintOf } from '../view/palette'
import { VisibleMarks } from '../features/visibleMarks'

const SAME = markValue(defineMark({ place: 'text', paint: paintOf(defineColor('same-text')) }), 0)
/** Longer selections are for something else than looking for the same text. */
const LONGEST = 200

/** Highlights the other places of the selected text on the screen. */
export class SelectionMatches {
  private wanted = ''
  private readonly shown: VisibleMarks
  private readonly unsubscribe: () => void

  constructor(private readonly view: EditorView) {
    this.shown = new VisibleMarks(view, (from, to, found) => this.find(from, to, found))
    this.unsubscribe = view.model.subscribe(update => this.updated(update))
  }

  dispose(): void {
    this.unsubscribe()
    selectedText.delete(this.view)
    this.shown.dispose()
  }

  private updated({ changes }: Update): void {
    const { text, selection } = this.view.model
    const range = mainRange(selection)
    const from = rangeFrom(range)
    const to = rangeTo(range)
    const isWanted = selection.ranges.length === 1 && !isCaret(range) && to - from <= LONGEST
    let wanted = isWanted ? text.slice(from, to) : ''
    if (!wanted.trim() || wanted.includes('\n')) wanted = ''
    if (wanted === this.wanted && (!wanted || !changes.length)) return
    this.wanted = wanted
    selectedText.set(this.view, wanted)
    this.shown.refresh()
  }

  private find(from: number, to: number, found: MarkBuffer): void {
    const { wanted } = this
    if (!wanted) return
    const { text, selection } = this.view.model
    const selected = rangeFrom(mainRange(selection))
    let at = findText(text, wanted, from, to)
    for (; at >= 0; at = findText(text, wanted, at + wanted.length, to))
      if (at !== selected && at + wanted.length <= text.length)
        found.push(at, at + wanted.length, SAME)
  }
}

export function selectionMatches(view: EditorView) {
  const matches = new SelectionMatches(view)
  return () => matches.dispose()
}
