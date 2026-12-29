import { replaceSelections } from '../model/commands'
import { copySelection, pasteText } from '../model/copy'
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
  replaceSelections(model, (_, index) => ({ ...parts[index]!, insert: '' }))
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
  const { model } = view
  const { document: pastedInto } = model
  const { version } = pastedInto
  try {
    const text = await navigator.clipboard.readText()
    const isSame = view.model === model && pastedInto.version === version
    if (!isSame || view.options.readOnly || !view.dom.isConnected) return false
    pasteText(model, text)
    view.reveal()
    view.focus()
    return true
  } catch {
    return false
  }
}
