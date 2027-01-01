import type { Accessor } from '@solidjs/signals'
import type { EditorPaneHandle, EditorPaneRenderContext } from './editorRegistry'
import type { EditorSession } from './editorDefinitions'
import type { EditorPane } from './editorPane'
import type { MenuItem } from '@salplabs/ui'
import type { CodeEditorSnapshot } from '../codeEditor/types'

/** What an editor group passes to the adapter that creates the pane of its active tab. */
export type PaneAdapterInput = {
  kind?: Accessor<string | null>
  key: Accessor<string>
  session: Accessor<EditorSession | null>
  context: Accessor<EditorPaneRenderContext | null>
  props: Accessor<Record<string, unknown>>
  loading: Accessor<boolean>
  error: Accessor<string | null>
  /**
   * Whether the group still shows this session. Commands call this, because memos may not have
   * updated yet.
   */
  isCurrent(session: EditorSession, key: string): boolean
  retry(): void
  binding: EditorPaneBinding
}

export type EditorGroupElements = {
  tabs: HTMLElement
  insertLine: HTMLElement
  content: HTMLElement
  pane: HTMLDivElement
}
/** The state of the visible text editor, with its menu and status text. */
export type EditorCode = CodeEditorSnapshot & {
  menu(): MenuItem[][]
  /** The caret position or the size of the selection. */
  detail(): string | undefined
}
/** What a pane can read from its editor group and report to it. */
export type EditorPaneBinding = {
  elements(): EditorGroupElements | null
  showPane(pane: EditorPane | null): void
  showCode(code: EditorCode | null): void
}
export type PaneAdapter = (input: PaneAdapterInput) => {
  pane: Accessor<EditorPane | null>
  handle: Accessor<EditorPaneHandle | null>
}
