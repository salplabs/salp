import type { ModelAnimationBinding } from '../animation/useModelAnimationBinding'
import type { ModelEditState } from './state'

/**
 * Undo and redo for what the studio is on. Logic edits the entity's controller files and the
 * brush its texture, so undo there steps through those writes; elsewhere through the geometry's.
 */
export function createStudioHistory(
  { studioFocus, sidePanel, previewRef, modelResource }: ModelEditState,
  {
    session,
    animation
  }: {
    session: { undo: () => Promise<void>; redo: () => Promise<void> }
    animation: ModelAnimationBinding
  }
) {
  const isEditingFiles = () => studioFocus() === 'behaviour' || !!previewRef()?.brush()
  return {
    canUndo: () =>
      isEditingFiles()
        ? (previewRef()?.canUndoFileEdit() ?? false)
        : (modelResource()?.history.undoSize ?? 0) > 0,
    canRedo: () =>
      isEditingFiles()
        ? (previewRef()?.canRedoFileEdit() ?? false)
        : (modelResource()?.history.redoSize ?? 0) > 0,
    undo() {
      if (sidePanel() === 'animate') return animation.undo()
      return isEditingFiles() ? previewRef()?.undoFileEdit() : session.undo()
    },
    redo() {
      if (sidePanel() === 'animate') return animation.redo()
      return isEditingFiles() ? previewRef()?.redoFileEdit() : session.redo()
    }
  }
}
export type StudioHistory = ReturnType<typeof createStudioHistory>
