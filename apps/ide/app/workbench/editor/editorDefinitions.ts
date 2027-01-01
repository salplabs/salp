import type { IdeTab } from './ideTabs'
import type { EditorPanelLayoutModel } from '../panels/createEditorPanelLayout'
import type { HistoryController } from './history'
import type { EditorPaneHandle, EditorToolbarSelect } from './editorRegistry'
import type { EditorTabRecovery } from './editorTabRecovery'
import type { ControlGroup } from '../panels/controls'
import type { EditorResourceHandle, EditorResourceRegistry } from '../resources/editorResourceStore'
import type { AnyEditorResource, ProjectResourceServices } from '../resources/editorResources'
import type { EditorActionGroup } from './editorActions'
import type { RuntimeLocalActionInput } from './localActionSources'
import type { IdeLanguageClient } from '../lsp/ideLanguageClient'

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

/** How an editor makes, restores and controls the sessions of its tabs. */
export interface SessionDefinition<Tab extends IdeTab = IdeTab> {
  kind: Tab['kind']
  toolbarControls?(session: EditorSession, pane: EditorPaneHandle | null): EditorToolbarSelect[]
  createViewState(tab: Tab): EditorViewState
  createSession(context: EditorSessionFactoryContext<Tab>): EditorSessionSetup
  /** How its tabs are saved and restored. Without it, they close with the window. */
  recovery?: EditorTabRecovery<Tab>
  actionAdapter: EditorActionAdapter<unknown>
  /** What the controls dialog lists for the keyboard and mouse while the editor shows. */
  controls?(): readonly ControlGroup[]
}

export type EditorDefinitionRegistry = {
  ensure?(kind: IdeTab['kind']): Promise<void>
  ensureRecovery?(draft: import('./editorTabRecovery').EditorRecoveryDraft): Promise<void>
  get(kind: IdeTab['kind']): SessionDefinition
  list(): readonly SessionDefinition[]
}

export type EditorSessionFactoryContext<Tab extends IdeTab = IdeTab> = {
  tab: Tab
  /** Also has the services of the project. */
  resources: EditorResourceRegistry
}

export type EditorServices = ProjectResourceServices & {
  /** Definition-owned project context lookup; panes never receive this through the workbench shell. */
  getContext?: (key: string) => unknown
  /** Answers the schema questions of visual editors. */
  lspClient?: IdeLanguageClient | null
}

export type EditorSessionSetup = {
  resources: Array<EditorResourceHandle<AnyEditorResource>>
  /** Typed by the definition that created the session and consumed by its pane. */
  context?: unknown | (() => unknown)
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
  tab: IdeTab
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
  readonly context?: unknown | (() => unknown)
  readonly history?: HistoryController
  dispose(): void
}

/** Resolve definition-owned context whether it is static or read on demand. */
export function editorSessionContext<T>(session: EditorSession): T | null {
  const value = session.context
  return (typeof value === 'function' ? value() : value) as T | null
}
