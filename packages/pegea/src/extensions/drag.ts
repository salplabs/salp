import { mapPosition, type Change } from '../model/changes'
import { isCaret, rangeFrom, rangeTo, singleSelection } from '../model/selection'
import type { EditorView } from '../view/editorView'
import { isMac } from '../view/keymap'

const speed = (v: number, lo: number, hi: number) =>
  Math.min(0, v - lo - 20) + Math.max(0, v - hi + 20)

const editors = new WeakMap<Element, EditorView>()
function contains(view: EditorView, position: number) {
  const { ranges } = view.model.selection
  for (let i = 0; i < ranges.length; i++) {
    const r = ranges[i]!
    if (rangeFrom(r) > position) return false
    if (!isCaret(r) && rangeTo(r) >= position) return true
  }
  return false
}

/** One edit per affected document. For independent documents insert first:
 * losing an edit race must never lose the dragged text. */
export function dropText(source: EditorView, target: EditorView, at: number, copy: boolean) {
  const { model } = source
  const into = target.model
  const same = into.document === model.document
  if (target.options.readOnly || !into.document.canEdit() || (same && contains(source, at)))
    return false
  const move = !copy && !source.options.readOnly && model.document.canEdit()
  const before = model.text
  const deletions: Change[] = []
  let insert = before.create('')
  for (const r of model.selection.ranges) {
    if (isCaret(r)) continue
    const from = rangeFrom(r),
      to = rangeTo(r)
    const part = before.cut(from, to)
    insert = insert.length ? insert.append(before.create('\n')).append(part) : part
    if (move) deletions.push({ from, to, insert: before.create('') })
  }
  if (!insert.length) return false
  const pos = same ? mapPosition(at, deletions, -1) : at
  const selection = singleSelection(pos, pos + insert.length)
  const addition = { from: at, to: at, insert }
  if (!into.edit({ exact: true, changes: same ? [...deletions, addition] : [addition], selection }))
    return false
  if (!same && move && model.text === before) model.edit({ exact: true, changes: deletions })
  target.focus()
  target.reveal()
  return true
}

/** Pointer capture keeps text drags private to editors. Native file drops
 * and the browser's touch selection never enter this path. */
export function drag(view: EditorView) {
  const { canvas, dom, model } = view
  editors.set(dom, view)
  let cancel: (() => void) | undefined
  function down(start: PointerEvent) {
    if (
      start.button ||
      start.shiftKey ||
      start.pointerType === 'touch' ||
      !start.isPrimary ||
      view.input.composing ||
      (isMac && start.ctrlKey) ||
      view.blockLayer.contains(start.target as Node) ||
      view.gutterPartAt(start.clientX)
    )
      return
    const { selection, text } = model
    if (selection.ranges.length === 1 && isCaret(selection.ranges[0]!)) return
    const origin = view.positionAt(start.clientX, start.clientY)
    if (!contains(view, origin) || view.labelAt(start.clientX, start.clientY)) return
    start.preventDefault()
    cancel?.()
    const { pointerId } = start
    canvas.setPointerCapture(pointerId)
    const oldCursor = canvas.style.cursor
    const abort = new AbortController()
    const { signal } = abort
    let frame = 0,
      active = false,
      pointer = start
    const caret = document.createElement('div')
    caret.style.cssText =
      'position:fixed;pointer-events:none;z-index:2147483647;width:2px;background:Highlight'
    const stop = (cancel = () => {
      abort.abort()
      cancelAnimationFrame(frame)
      caret.remove()
      if (canvas.hasPointerCapture(pointerId)) canvas.releasePointerCapture(pointerId)
      canvas.style.cursor = oldCursor
      cancel = undefined
    })
    const draw = () => track()
    function track(drop = false) {
      frame = 0
      if (model.selection !== selection || text !== model.text) return stop()
      const { clientX: x, clientY: y } = pointer
      const hit = document.elementFromPoint(x, y)
      const root = hit?.closest('.salp-code')
      const target = root && editors.get(root)
      if (
        !target ||
        target.options.readOnly ||
        target.input.composing ||
        target.blockLayer.contains(hit) ||
        target.gutterPartAt(x)
      ) {
        caret.remove()
        if (!drop) canvas.style.cursor = 'not-allowed'
        return
      }
      const box = target.dom.getBoundingClientRect()
      const dx = speed(x, box.left + target.gutterWidth, box.right),
        dy = speed(y, box.top, box.bottom)
      if (!drop && (dx || dy)) {
        target.dom.scrollTop += dy
        target.dom.scrollLeft += dx
        frame = requestAnimationFrame(draw)
      }
      const at = target.positionAt(x, y)
      const copy = !!view.options.readOnly || (isMac ? pointer.altKey : pointer.ctrlKey)
      if (drop) {
        dropText(view, target, at, copy)
        return
      }
      const place = target.boxOf(at)
      if (!place || (target.model.document === model.document && contains(view, at))) {
        canvas.style.cursor = 'not-allowed'
        caret.remove()
        return
      }
      canvas.style.cursor = copy ? 'copy' : 'move'
      caret.style.height = target.lineHeight + 'px'
      caret.style.left = place.left + 'px'
      caret.style.top = place.top + 'px'
      if (!caret.isConnected) document.body.append(caret)
    }
    canvas.addEventListener(
      'pointermove',
      event => {
        if (event.pointerId !== pointerId) return
        if (
          !active &&
          Math.abs(start.clientX - event.clientX) + Math.abs(start.clientY - event.clientY) < 4
        )
          return
        active = true
        pointer = event
        if (!frame) frame = requestAnimationFrame(draw)
      },
      { signal }
    )
    canvas.addEventListener(
      'pointerup',
      event => {
        if (event.pointerId !== pointerId) return
        pointer = event
        stop()
        if (active) track(true)
        else if (model.text === text && model.selection === selection) {
          view.focus()
          model.select(singleSelection(origin))
        }
      },
      { signal }
    )
    canvas.addEventListener('lostpointercapture', stop, { signal })
    window.addEventListener('blur', stop, { signal })
    window.addEventListener(
      'keydown',
      e => {
        if (e.key === 'Escape') {
          e.preventDefault()
          e.stopPropagation()
          stop()
        }
      },
      { signal, capture: true }
    )
  }
  canvas.addEventListener('pointerdown', down, true)
  return () => {
    cancel?.()
    editors.delete(dom)
    canvas.removeEventListener('pointerdown', down, true)
  }
}
