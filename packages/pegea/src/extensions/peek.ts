import type { Text } from '../text/text'
import { columnAt } from '../text/columns'
import type { Language } from '../language/language'
import { EditorDocument } from '../model/document'
import { EditorModel } from '../model/editorModel'
import { clampSelection, isCaret, mainRange, singleSelection } from '../model/selection'
import { EditorView } from '../view/editorView'
import { inheritRenderer } from '../features/inheritRenderer'
import { MarkSet } from '../marks/markSet'
import { defineMark, SELECTION } from '../view/palette'

const TARGET = defineMark({ place: 'line', paint: SELECTION })

/** The owner must pin unsaved documents before releasing the peek's reference. */
export interface PeekLease {
  document: EditorDocument
  release(): void
  retainUnsaved(): void
}
let active: (() => void) | undefined
// The last request owns focus, even if an earlier document loads later.
let latest = 0
/** Lines are zero based. Scrolls through all of the text, but only activation acquires a document. */
export function peek(
  outer: EditorView,
  text: Text,
  language: Language,
  first: number,
  /** The position that it leads to. */
  target: number,
  /** How many lines high it is, also if the text has fewer. */
  count: number,
  /** Null where nothing can be edited. */
  acquire: ((signal: AbortSignal) => Promise<PeekLease | null>) | null,
  onClose?: () => void
) {
  if (outer.dom.closest('[data-peek]')) throw new Error('Nested peek')
  const element = document.createElement('div')
  element.dataset.peek = ''
  element.className = 'salp-code'
  element.tabIndex = -1
  element.setAttribute('role', 'region')
  const label = acquire ? 'Code preview, Enter to edit' : 'Read-only code preview'
  element.setAttribute('aria-label', label)
  first = Math.max(0, Math.min(first, text.lines - 1))
  count = Math.max(1, Math.min(12, count))
  const line = Math.max(
    first,
    Math.min(text.lineAt(Math.min(target, text.length)), first + count - 1)
  )
  const start = text.lineStart(line)
  target = Math.max(start, Math.min(target, text.lineEnd(line)))
  element.style.cssText = '--salp-code-width:100%;height:' + count + 'lh'
  // It reads the text it was given and shares that tree, so nothing is copied or scanned.
  const view = new EditorView(element, new EditorModel(new EditorDocument(text, language)), {
    label,
    gutter: false,
    readOnly: true,
    tabSize: outer.tabSize
  })
  const marks = new MarkSet()
  marks.set([start], [start], [TARGET])
  view.showMarks(marks)
  view.model.select(singleSelection(target))
  const x = columnAt(text.slice(start, target), target - start, outer.tabSize) * outer.charWidth
  // Far to the right, a third of the width is left for what comes before it.
  view.scrollToLine(first, 0, x > (outer.width * 2) / 3 ? x - outer.width / 3 : 0)
  inheritRenderer(outer, view)
  const controller = new AbortController()
  let lease: PeekLease | null = null,
    version = 0,
    pending = false
  const close = () => {
    if (controller.signal.aborted) return
    controller.abort()
    unregister()
    if (active === close) active = undefined
    const focused = element.contains(document.activeElement)
    view.dispose()
    view.model.dispose()
    if (lease) {
      if (lease.document.version !== version) lease.retainUnsaved()
      lease.release()
      lease = null
    }
    element.replaceChildren()
    element.remove()
    onClose?.()
    if (focused) outer.focus()
  }
  const unregister = outer.use(() => close)
  async function edit() {
    if (!acquire || lease || pending || controller.signal.aborted) return
    const request = ++latest
    pending = true
    let opened: PeekLease | null
    try {
      opened = await acquire(controller.signal)
    } catch (error) {
      if (request === latest && !controller.signal.aborted) throw error
      return
    } finally {
      pending = false
    }
    if (!opened || request !== latest || controller.signal.aborted || !opened.document.canEdit()) {
      opened?.release()
      return
    }
    active?.()
    active = close
    lease = opened
    version = lease.document.version
    const { model: preview, scrollPosition, scrollLeft } = view
    const model = new EditorModel(lease.document)
    // A click has already put the caret there. The document may be shorter than what was shown.
    model.select(clampSelection(preview.selection, model.text.length))
    view.open(model, { ...view.options, readOnly: false }, { ...scrollPosition, left: scrollLeft })
    view.input.element.setAttribute('aria-label', 'Edit preview')
    preview.dispose()
    view.focus()
    view.flush()
  }
  // Text can be selected and copied without editing.
  element.onclick = () => {
    if (isCaret(mainRange(view.model.selection))) void edit()
  }
  element.onfocus = () => view.focus()
  element.onkeydown = e => {
    e.stopPropagation()
    if (e.isComposing) return
    if (e.key === 'Escape') {
      e.preventDefault()
      close()
    } else if (!lease && e.key === 'Enter') {
      e.preventDefault()
      void edit()
    }
  }
  element.onwheel = element.onpointerdown = (e: Event) => e.stopPropagation()
  return {
    element,
    edit,
    close,
    /** The editor while it edits. */
    get view() {
      return lease ? view : undefined
    }
  }
}
