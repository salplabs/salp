import { register } from '../features/register'
import type { Change } from '../model/changes'
import type { Edit } from '../model/editorModel'
import { mainRange, rangeFrom, rangeTo, singleSelection } from '../model/selection'
import type { EditorView } from '../view/editorView'

/** One verified group. A foreign edit, composition or second caret ends the session. */
export function linkedEditing(starts: Int32Array, length: number, blocked: () => boolean) {
  return (view: EditorView) => {
    const { model } = view
    const idle = () => {}
    if (model.extendEdit || starts.length < 2 || starts.length > 256 || length < 1 || length > 256)
      return idle
    const name = model.text.slice(starts[0]!, starts[0]! + length)
    if (!/^[a-z_]\w*$/i.test(name)) return idle
    let source = -1
    const { head } = mainRange(model.selection)
    for (let i = 0; i < starts.length; i++) {
      const start = starts[i]!
      if (
        start < 0 ||
        start + length > model.text.length ||
        (i && start <= starts[i - 1]! + length) ||
        model.text.slice(start, start + length) !== name
      )
        return idle
      if (start <= head && head <= start + length) source = i
    }
    if (source < 0) return idle
    let first: Change | undefined
    let delta = 0
    const outside = () => {
      const range = mainRange(model.selection)
      return (
        model.selection.ranges.length !== 1 ||
        rangeFrom(range) < starts[source]! ||
        rangeTo(range) > starts[source]! + length
      )
    }
    const extend = (edit: Edit) => {
      const c = edit.changes[0]!
      const start = starts[source]!
      const from = c.from - start,
        to = c.to - start
      if (
        outside() ||
        view.options.readOnly ||
        view.input.composing ||
        blocked() ||
        edit.changes.length !== 1 ||
        from < 0 ||
        to > length ||
        c.insert.length > 256 ||
        !/^\w*$/.test(c.insert.slice(0, c.insert.length)) ||
        (edit.selection && edit.selection.ranges.length !== 1)
      )
        return edit
      delta = c.insert.length - (to - from)
      if (length + delta > 256) return edit
      const changes = new Array<Change>(starts.length)
      for (let i = 0; i < starts.length; i++)
        changes[i] = { from: starts[i]! + from, to: starts[i]! + to, insert: c.insert }
      first = changes[0]
      const range = edit.selection && mainRange(edit.selection)
      const shift = source * delta
      return {
        ...edit,
        changes,
        selection: range && singleSelection(range.anchor + shift, range.head + shift)
      }
    }
    const key = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return false
      stop()
      return true
    }
    const unsubscribe = model.subscribe(({ changes }) => {
      if (changes.length) {
        if (changes[0] !== first) return stop()
        first = undefined
        length += delta
        for (let i = 1; i < starts.length; i++) starts[i] = starts[i]! + delta * i
      }
      if (outside()) stop()
    })
    function stop() {
      if (model.extendEdit !== extend) return
      model.extendEdit = undefined
      unsubscribe()
      forgetKey()
    }
    model.extendEdit = extend
    const forgetKey = register(view.keyHandlers, key)
    return stop
  }
}
