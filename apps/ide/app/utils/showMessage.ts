import { useToast } from '~/composables/useToast'

type Editor = 'code' | 'flow' | 'json-form' | 'model' | 'voxel'
type Color = 'info' | 'warning' | 'error'

/**
 * Tells the user what an editor found, did or could not do. Each kind of editor has one
 * notification, and what it says next takes the place of what it said before. An error has its
 * own, which stays until somebody closes it.
 */
export function showMessage(
  editor: Editor,
  title: string,
  color: Color = 'info',
  description?: string
): void {
  const isError = color === 'error'
  useToast().add({
    id: `${editor}-${isError ? 'error' : 'editor'}`,
    title,
    color,
    description,
    duration: isError ? 0 : undefined
  })
}

export function showError(editor: Editor, title: string, error: unknown): void {
  showMessage(editor, title, 'error', error instanceof Error ? error.message : String(error))
}
