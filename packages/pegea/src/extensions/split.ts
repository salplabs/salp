import { inheritRenderer } from '../features/inheritRenderer'
import { EditorDocument } from '../model/document'
import { EditorModel } from '../model/editorModel'
import { EditorView } from '../view/editorView'
import type { Text } from '../text/text'
import { MarkSet, MarkBuffer } from '../marks/markSet'
import { defineColor, defineMark, paintOf, markValue } from '../view/palette'
import type { BlockContent, BlockHandle } from '../view/blocks'

const deleted = markValue(defineMark({ place: 'line', paint: paintOf(defineColor('removed')) }), 0)

/** A single spacer accounts for the complete difference in hunk heights. */
function spacer(blocks: BlockContent[], view: EditorView, end: number, count: number) {
  if (!count) return
  const { lines } = view.model.text
  const height = count * view.lineHeight
  blocks.push({
    line: Math.min(end, lines - 1),
    isAbove: end < lines,
    height,
    render() {
      const gap = document.createElement('div')
      gap.style.height = height + 'px'
      gap.setAttribute('aria-hidden', 'true')
      return gap
    }
  })
}

export class Split {
  readonly left: EditorView
  private readonly marks = new MarkSet()
  private readonly buffer = new MarkBuffer()
  private added: BlockHandle[] = []
  private readonly blocks: BlockContent[] = []
  private readonly stop: () => void
  constructor(
    private readonly right: EditorView,
    base: Text
  ) {
    const parent = right.dom.parentElement!
    const left = (this.left = new EditorView(
      parent,
      new EditorModel(new EditorDocument(base, right.model.language)),
      { readOnly: true, folding: false, label: 'Original text', wraps: false }
    ))
    inheritRenderer(right, left)
    right.dom.before(left.dom)
    const { display } = parent.style,
      { flex } = right.dom.style
    parent.style.display = 'flex'
    left.dom.style.flex = right.dom.style.flex = '1 1 0'
    left.showMarks(this.marks)
    const { wraps } = right.options
    if (wraps) right.setOptions({ wraps: false })
    const sync = (a: EditorView, b: EditorView) => {
      if (a.scrollTop === b.scrollTop) return
      const line = b.layout.lineAt(a.scrollTop)
      b.scrollToLine(line, a.scrollTop - b.layout.topOf(line))
    }
    const a = left.onRendered(() => sync(left, right)),
      b = right.onRendered(() => sync(right, left))
    this.stop = () => {
      a()
      b()
      parent.style.display = display
      right.dom.style.flex = flex
      if (wraps) right.setOptions({ wraps })
    }
  }
  reset() {
    this.left.unfoldAll()
    this.left.removeBlocks(this.added)
    this.blocks.length = 0
    this.buffer.clear()
  }
  hide(line: number, count: number, content: BlockContent) {
    this.left.fold(line, count)
    this.blocks.push({ ...content, line })
  }
  change(oldFrom: number, oldTo: number, from: number, to: number, blocks: BlockContent[]) {
    const { text } = this.left.model
    if (oldTo > oldFrom) this.buffer.push(text.lineStart(oldFrom), text.lineEnd(oldTo - 1), deleted)
    const extra = to - from - (oldTo - oldFrom)
    if (extra > 0) spacer(this.blocks, this.left, oldTo, extra)
    else spacer(blocks, this.right, to, -extra)
  }
  finish() {
    this.marks.replace(0, Infinity, this.buffer)
    this.added = this.left.addBlocks(this.blocks)
    const { scrollTop } = this.right,
      { layout } = this.left
    const line = layout.lineAt(scrollTop)
    this.left.scrollToLine(line, scrollTop - layout.topOf(line))
  }
  dispose() {
    this.stop()
    this.left.dispose()
    this.left.model.dispose()
  }
}
