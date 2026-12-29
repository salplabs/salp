import type { Text } from '../text/text'
import type { Language } from '../language/language'
import type { EditorDocument } from '../model/document'
import { EditorModel } from '../model/editorModel'
import { singleSelection } from '../model/selection'
import { EditorView } from '../view/editorView'
import { inheritRenderer } from '../features/inheritRenderer'
import { renderLine } from '../features/staticCode'

/** The owner must pin unsaved documents before releasing the peek's reference. */
export interface PeekLease {
  document: EditorDocument
  release(): void
  retainUnsaved(): void
}
let active: (() => void) | undefined
// The last request owns focus, even if an earlier document loads later.
let latest = 0
/** Lines are zero based. Only activation acquires a document and mounts an editor. */
export function peek(
  outer: EditorView,
  text: Text,
  language: Language,
  first: number,
  target: number,
  count: number,
  acquire: (signal: AbortSignal) => Promise<PeekLease | null>,
  onClose?: () => void
) {
  if (outer.dom.closest('[data-peek]')) throw new Error('Nested peek')
  const element = document.createElement('div')
  element.dataset.peek = ''
  element.className = 'salp-code'
  element.tabIndex = 0
  element.setAttribute('role', 'region')
  element.setAttribute('aria-label', 'Code preview, Enter to edit')
  first = Math.max(0, Math.min(first, text.lines - 1))
  const end = Math.min(text.lines, first + Math.max(1, Math.min(12, count)))
  target = Math.max(first, Math.min(target, end - 1))
  element.style.cssText =
    '--salp-code-width:100%;white-space:pre;overscroll-behavior:contain;height:' +
    (end - first) +
    'lh;tab-size:' +
    outer.tabSize
  let state = text.stateAt(text.lineStart(first))
  for (let i = first; i < end; i++) {
    const row = document.createElement('div')
    row.style.height = '1lh'
    if (i === target) row.style.background = 'var(--salp-code-selection)'
    const start = text.lineStart(i),
      to = text.lineEnd(i)
    state = renderLine(row, text.slice(start, Math.min(start + 512, to)), language, state)
    if (to - start > 512 && i + 1 < end) state = text.stateAt(text.lineStart(i + 1))
    element.append(row)
  }
  const controller = new AbortController()
  let inner: EditorView | undefined,
    lease: PeekLease | null = null,
    version = 0,
    pending = false
  const close = () => {
    if (controller.signal.aborted) return
    controller.abort()
    unregister()
    if (active === close) active = undefined
    const focused = element.contains(document.activeElement)
    inner?.dispose()
    inner?.model.dispose()
    inner = undefined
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
  async function edit(event?: MouseEvent) {
    if (inner || pending || controller.signal.aborted) return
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
    const left = element.scrollLeft
    element.replaceChildren()
    element.tabIndex = -1
    const model = new EditorModel(lease.document)
    inner = new EditorView(element, model, {
      label: 'Edit preview',
      gutter: false,
      tabSize: outer.tabSize
    })
    inheritRenderer(outer, inner)
    inner.scrollToLine(Math.min(first, model.text.lines - 1), 0, left)
    inner.flush()
    const pos = event
      ? inner.positionAt(event.clientX, event.clientY)
      : model.text.lineStart(Math.min(target, model.text.lines - 1))
    model.select(singleSelection(pos))
    inner.focus()
    inner.reveal()
    inner.flush()
  }
  element.onclick = e => void edit(e)
  element.onkeydown = e => {
    e.stopPropagation()
    if (e.isComposing) return
    if (e.key === 'Escape') {
      e.preventDefault()
      close()
    } else if (!inner && e.key === 'Enter') {
      e.preventDefault()
      void edit()
    }
  }
  element.onwheel = element.onpointerdown = (e: Event) => e.stopPropagation()
  return {
    element,
    edit,
    close,
    get view() {
      return inner
    }
  }
}
