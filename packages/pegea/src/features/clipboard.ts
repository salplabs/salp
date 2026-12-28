import { insertText, replaceSelections } from '../model/commands'
import { copySelection } from '../model/copy'
import { isCaret } from '../model/selection'
import type { EditorView } from '../view/editorView'

/** Whether something is selected, so that copying and cutting are worth offering. */
export const hasSelection = ({ model }: EditorView) => !model.selection.ranges.every(isCaret)

/** Copies for a menu, where the browser does not do it by itself. */
export async function copyToClipboard(view: EditorView): Promise<boolean> {
  const copy = copySelection(view.model)
  view.focus()
  if (!copy) return false
  try {
    await navigator.clipboard.writeText(copy.text)
    return true
  } catch {
    return false
  }
}

export async function cutToClipboard(view: EditorView): Promise<boolean> {
  const { model } = view
  const { document, selection } = model
  const { version } = document
  if (view.options.readOnly || !(await copyToClipboard(view))) return false
  // Only what was copied may go away.
  if (document.version !== version || model.selection !== selection) return false
  const { parts } = copySelection(model)!
  let index = 0
  replaceSelections(model, () => ({ ...parts[index++]!, insert: '' }))
  view.reveal()
  return true
}

/**
 * Pastes for a menu. Leave the keyboard to the browser: reading the clipboard makes WebKit ask the
 * user first.
 */
export async function pasteFromClipboard(view: EditorView): Promise<boolean> {
  if (view.options.readOnly) return false
  view.focus()
  try {
    if (document.execCommand('paste')) return true
  } catch {
    // Most browsers do not let a page do this.
  }
  const { document: pastedInto } = view.model
  const { version } = pastedInto
  try {
    const text = await navigator.clipboard.readText()
    if (pastedInto.version !== version || view.options.readOnly || !view.dom.isConnected)
      return false
    insertText(view.model, text.replace(/\r\n?/g, '\n'))
    view.reveal()
    view.focus()
    return true
  } catch {
    return false
  }
}
