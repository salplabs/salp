import type { Accessor } from '@solidjs/signals'
import type { EditorPaneEvent, EditorPaneHandle, EditorPaneRenderContext } from './editorRegistry'
import type { EditorTab } from '~/workbench/tabs/editorTabs'
import type {
  EditorSession,
  EditorSessionSetup,
  EditorViewState,
  PaneSession,
  SessionDefinition
} from './editorDefinitions'
import type { PaneModel, PaneStatus } from './editorPane'
import type { MenuItem } from '@salplabs/ui'
import type { CodeEditorSnapshot } from '~/workbench/codeEditor/types'

/** A session as it shows in an editor group, until the group shows another one or closes it. */
export type SessionPane<
  Tab extends EditorTab = EditorTab,
  Setup extends EditorSessionSetup = EditorSessionSetup,
  View extends EditorViewState = EditorViewState,
  State = unknown
> = {
  /** Names the tab and what it edits. */
  key: string
  session: PaneSession<Tab, Setup, View>
  /** The tab, its view state and what the workbench lends it. Keeps the last value once closed. */
  context: Accessor<EditorPaneRenderContext<Tab, Setup, View, State>>
  /** Whether the group still shows it. Commands ask, because what is published follows later. */
  isCurrentNow(): boolean
  /** Tells the workbench what happened in the editor. Does nothing once the pane is closed. */
  emit(event: EditorPaneEvent<State>): void
  /** Does nothing once the pane is closed. */
  updateViewState(edit: (draft: View) => void): void
  /** Gives the workbench the commands of the component. Returns what takes them back. */
  connect(handle: EditorPaneHandle, panels?: EditorSession['panels']): () => void
  /** What the text editor shows around the text, or null when it leaves. */
  showCode(code: EditorCode | null): void
}

export type PaneFor<Session extends SessionDefinition> = SessionPane<
  Extract<EditorTab, { kind: Session['kind'] }>,
  ReturnType<Session['createSession']>,
  ReturnType<Session['createViewState']>,
  ReturnType<Session['actionAdapter']['getState']>
>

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
