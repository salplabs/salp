import type { EditorView } from '../view/editorView'

/** Scrolls to a distance from the start of the document, which stays exact in very long ones. */
export function scrollTo(view: EditorView, top: number): void {
  const line = view.layout.lineAt(top)
  view.scrollToLine(line, top - view.layout.topOf(line))
}
