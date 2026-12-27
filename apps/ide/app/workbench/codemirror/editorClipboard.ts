import type { EditorSelection, EditorState } from '@codemirror/state'

export function selectedEditorText(state: EditorState): string {
  return state.selection.ranges
    .filter(range => !range.empty)
    .map(range => state.sliceDoc(range.from, range.to))
    .join('\n')
}

export function cutEditorSelection(state: EditorState, selection: EditorSelection) {
  const changes = state.changes(
    selection.ranges
      .filter(range => !range.empty)
      .map(range => ({ from: range.from, to: range.to, insert: '' }))
  )
  return {
    changes,
    selection: selection.map(changes, -1)
  }
}

export async function writeEditorClipboardText(
  text: string,
  clipboard: Pick<Clipboard, 'writeText'> | null | undefined
): Promise<boolean> {
  if (!clipboard?.writeText) return false
  try {
    await clipboard.writeText(text)
    return true
  } catch {
    return false
  }
}
