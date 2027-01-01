import { register } from '../features/register'
import { pause } from './pause'
import { insertText } from '../model/commands'
import { mainRange, isCaret } from '../model/selection'
import type { EditorView } from '../view/editorView'
import type { BlockHandle } from '../view/blocks'
import { LabelSet } from '../view/labels'

/** The host gives snippets and completion precedence through blocked. */
export function suggestions(
  view: EditorView,
  provide: (position: number, signal: AbortSignal) => Promise<string | undefined>,
  blocked: () => boolean
) {
  const { model } = view
  const labels = new LabelSet()
  const hide = view.showLabels(labels)
  let at = -1,
    rest = '',
    block: BlockHandle | undefined
  const selection = () => mainRange(model.selection)
  const allowed = () =>
    !view.options.readOnly &&
    !view.input.composing &&
    model.selection.ranges.length === 1 &&
    isCaret(selection()) &&
    !blocked()
  const clear = () => {
    if (!rest) return
    labels.setLabels([], [])
    block?.remove()
    block = undefined
    rest = ''
  }
  const show = (text: string) => {
    clear()
    if (!text) return
    rest = text
    at = selection().head
    const lines = text.split('\n')
    labels.setLabels([at], [{ text: lines.shift()!, onClick: () => accept() }])
    if (lines.length) {
      const element = document.createElement('div')
      element.style.cssText = 'white-space:pre;color:var(--salp-code-label);user-select:none'
      element.textContent = lines.join('\n')
      element.setAttribute('aria-hidden', 'true')
      block = view.addBlocks([
        {
          line: model.text.lineAt(at),
          isAbove: false,
          inline: true,
          height: lines.length * view.lineHeight,
          render: () => element
        }
      ])[0]
    }
  }
  const ask = pause(async signal => {
    if (!allowed()) return
    const text = await provide(selection().head, signal)
    if (!signal.aborted && allowed() && text) show(text)
  })
  const stop = model.subscribe(({ changes }) => {
    ask()
    if (!allowed()) return clear()
    const c = changes[0]
    if (
      rest &&
      changes.length === 1 &&
      c!.from === at &&
      c!.to === at &&
      c!.insert.length <= rest.length &&
      rest.startsWith(c!.insert.toString()) &&
      selection().head === at + c!.insert.length
    ) {
      show(rest.slice(c!.insert.length))
      return
    }
    clear()
    ask(250)
  })
  function accept(word = false) {
    if (!rest || !allowed()) return false
    insertText(model, word ? (/^\s*(?:[\p{L}\p{N}_]+|.)/u.exec(rest)?.[0] ?? rest) : rest)
    view.reveal()
    return true
  }
  const dismiss = () => {
    ask()
    clear()
  }
  const key = (e: KeyboardEvent) => {
    if (!rest || e.isComposing || !allowed()) return false
    if (e.key === 'Escape') {
      dismiss()
      return true
    }
    if (e.altKey) return e.key === 'ArrowRight' && accept(true)
    return e.key === 'Tab' && !e.shiftKey && !e.ctrlKey && !e.metaKey && accept()
  }
  const forgetKey = register(view.keyHandlers, key)
  const update = view.onRendered(() => {
    if (rest && !allowed()) clear()
  })
  ask(250)
  return {
    accept,
    dismiss,
    get text() {
      return rest
    },
    dispose() {
      dismiss()
      update()
      stop()
      hide()
      forgetKey()
    }
  }
}
