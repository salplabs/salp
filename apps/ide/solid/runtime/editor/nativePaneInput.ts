import type { Accessor } from '@solidjs/signals'
import type { EditorPaneRenderContext } from '../../../app/workbench/editor/editorRegistry'
import type { EditorSession } from '../../../app/workbench/editor/editorDefinitions'
import type { WorkbenchEditorGroupBinding } from './bridge'
/** One retained canonical session, with renderer-specific presentation adapters. */
export type NativePaneAdapterInput = {
  kind?: Accessor<string | null>
  key: Accessor<string>
  session: Accessor<EditorSession | null>
  context: Accessor<EditorPaneRenderContext | null>
  props: Accessor<Record<string, unknown>>
  loading: Accessor<boolean>
  error: Accessor<string | null>
  /** Command-time admission against canonical selection, independent of graph settlement. */
  isCurrent(session: EditorSession, key: string): boolean
  retry(): void
  binding: WorkbenchEditorGroupBinding
}
