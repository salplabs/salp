import type { Accessor } from '@solidjs/signals'
import type { EditorPaneEvent, EditorPaneHandle, EditorPaneRenderContext } from './editorRegistry'
import type { IdeTab } from './ideTabs'
import type { EditorSession } from './editorDefinitions'
import type { EditorPane, PaneModel, PaneStatus } from './editorPane'
import type { MenuItem } from '@salplabs/ui'
import type { CodeEditorSnapshot } from '../codeEditor/types'

/** A session as it shows in an editor group, until the group shows another one or closes it. */
export type SessionPane<Tab extends IdeTab = IdeTab> = {
  /** Names the tab and what it edits. */
  key: string
  session: EditorSession & { tab: Tab }
  /** The tab, its view state and what the workbench lends it. Keeps the last value once closed. */
  context: Accessor<EditorPaneRenderContext<Tab>>
  /** Whether the group still shows it. Commands ask, because what is published follows later. */
  isCurrentNow(): boolean
  /** Tells the workbench what happened in the editor. Does nothing once the pane is closed. */
  emit(event: EditorPaneEvent): void
  /** Does nothing once the pane is closed. */
  updateViewState(edit: (draft: Record<string, unknown>) => void): void
  /** Gives the workbench the commands of the component. Returns what takes them back. */
  connect(handle: EditorPaneHandle, panels?: EditorSession['panels']): () => void
  showCode: EditorPaneBinding['showCode']
}

/** What an editor shows for a session. */
export type PaneContent<Model extends PaneModel = PaneModel> = {
  /** As long as this is not true, the pane shows the status, or nothing. */
  isReady?(): boolean | PaneStatus
  /**
   * Makes the model of the component. What it creates lasts until the pane closes. It runs in an
   * effect, so memos belong in the pane function around it.
   */
  open(): Model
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
