import { createMemo, type Accessor } from '@solidjs/signals'
import type { EditorSession } from './editorDefinitions'

/** UI publication and guarded semantic history commands over one session owner. */
export function useEditorSessionBinding(
  session: Accessor<EditorSession | null>,
  snapshotSession?: () => EditorSession | null
) {
  const commandSession = snapshotSession ?? session
  const canUndo = createMemo(() => Boolean(session()?.history?.canUndo))
  const canRedo = createMemo(() => Boolean(session()?.history?.canRedo))

  async function undo(): Promise<boolean> {
    const controller = commandSession()?.history
    if (!controller?.canUndo) return false
    await controller.undo()
    return true
  }

  async function redo(): Promise<boolean> {
    const controller = commandSession()?.history
    if (!controller?.canRedo) return false
    await controller.redo()
    return true
  }

  return { canUndo, canRedo, undo, redo }
}
