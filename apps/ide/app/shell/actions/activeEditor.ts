import type { EditorFiles } from '~/files/editorFiles'
import type { Accessor } from '@solidjs/signals'
import type { ActionContext } from './actions'
import type { EditorCommands } from '~/workbench/editor/useSalpEditorWorkspace'

/** The focused editor, which most commands act on. */
export interface ActiveEditorOptions {
  hasEditor?: Accessor<boolean>
  editor: Accessor<
    | (Pick<EditorFiles, 'saveActive' | 'saveAll' | 'closeFile'> &
        Partial<EditorFiles & EditorCommands>)
    | null
  >
}

export const inProject = (ctx: ActionContext): boolean => ctx.hasProject

/** Files can also be open without a project. */
export const editorAvailable =
  ({ hasEditor }: ActiveEditorOptions) =>
  (ctx: ActionContext): boolean =>
    ctx.hasProject || Boolean(hasEditor?.())
