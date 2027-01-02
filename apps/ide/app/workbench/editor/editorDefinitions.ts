import type { EditorTab } from '~/workbench/tabs/editorTabs'
import type { EditorPanelLayoutModel } from '~/workbench/editorPanels/createEditorPanelLayout'
import type { HistoryController } from './history'
import type { EditorToolbarSelect, PaneCommands } from './editorRegistry'
import type { ControlGroup } from '~/workbench/editorPanels/controls'
import type {
  EditorResourceHandle,
  EditorResourceRegistry
} from '~/workbench/resources/editorResourceStore'
import type { AnyEditorResource } from '~/workbench/resources/editorResources'
import type { EditorActionGroup } from './editorActions'
import type { RuntimeLocalActionInput } from './localActionSources'

export type EditorViewState = Record<string, unknown>

type EditorActionContext = RuntimeLocalActionInput & {
  session: EditorSession
}

// Methods, so that adapters of all states and editors of all tabs fit in one list.
export interface EditorActionAdapter<State> {
  getState(viewState: EditorViewState, session?: EditorSession): State
  writeState(viewState: EditorViewState, state: State): void
  createGroups(context: EditorActionContext, state: State): EditorActionGroup[]
  createSettingsGroups?(): EditorActionGroup[]
}

/** How an editor makes and controls the sessions of its tabs. */
export interface SessionDefinition<
  Tab extends EditorTab = EditorTab,
  Setup extends EditorSessionSetup = EditorSessionSetup,
  View extends EditorViewState = EditorViewState,
  State = unknown
> {
  kind: Tab['kind']
  toolbarControls?(session: EditorSession, pane: PaneCommands): EditorToolbarSelect[]
  createViewState(tab: Tab): View
  createSession(context: EditorSessionFactoryContext<Tab>): Setup
  actionAdapter: EditorActionAdapter<State>
  /** What the controls dialog lists for the keyboard and mouse while the editor shows. */
  controls?(): readonly ControlGroup[]
}

export type EditorSessionFactoryContext<Tab extends EditorTab = EditorTab> = {
  tab: Tab
  /** Also has the services of the project. */
  resources: EditorResourceRegistry
}

export type EditorSessionSetup = {
  resources: Array<EditorResourceHandle<AnyEditorResource>>
  /** Typed by the definition that created the session and consumed by its pane. */
  context?: object | null
}

/** Runtime owner shared by every mounted editor pane. */
export type EditorSession = {
  panels?: Pick<
    EditorPanelLayoutModel,
    | 'descriptors'
    | 'state'
    | 'snapshot'
    | 'activate'
    | 'toggle'
    | 'setOpen'
    | 'setCollapsed'
    | 'setSize'
    | 'resetSize'
    | 'notifyResizeEnd'
    | 'open'
    | 'hasPanel'
    | 'isVisible'
  > & { readonly mobile?: boolean; setMobile?(mobile: boolean): void }
  tab: EditorTab
  identity: string
  /** Stable authored workspace scope for per-resource UI preferences. */
  readonly workspaceKey?: string
  readonly definition: SessionDefinition
  readonly viewState: EditorViewState
  /** Canonical commands retain state before native presentation publication. */
  updateViewState?(edit: (draft: EditorViewState) => void): void
  snapshotViewState?(): Readonly<EditorViewState>
  /**
   * Hands over how to read what only the open editor knows, like its selection. The returned
   * function saves it and has to run before the editor goes.
   */
  connectViewState?(read: () => EditorViewState): () => void
  readonly resources: readonly AnyEditorResource[]
  readonly context?: object | null
  readonly history?: HistoryController
  dispose(): void
}

/** The resources and services supplied by this editor's factory. */
export type PaneSession<
  Tab extends EditorTab,
  Setup extends EditorSessionSetup,
  View extends EditorViewState
> = Omit<EditorSession, 'tab' | 'context' | 'resources' | 'viewState'> & {
  tab: Tab
  readonly viewState: View
  readonly resources: readonly Setup['resources'][number]['resource'][]
} & Pick<Setup, Extract<'context', keyof Setup>>
