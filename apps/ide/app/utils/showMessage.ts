import { useToast } from '~/composables/useToast'

type Editor = 'code' | 'flow' | 'json-form' | 'model' | 'voxel'
type Color = 'info' | 'warning' | 'error'

/**
 * Tells the user what an editor found, did or could not do. Each kind of editor has one
 * notification: what it says next takes the place of what it said before.
 */
export function showMessage(
  editor: Editor,
  title: string,
  color: Color = 'info',
  description?: string
): void {
  useToast().add({ id: `${editor}-editor`, title, color, description })
}

export function showError(editor: Editor, title: string, error: unknown): void {
  showMessage(editor, title, 'error', error instanceof Error ? error.message : String(error))
}
