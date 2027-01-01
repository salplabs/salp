import type { IdeTab } from './ideTabs'
import type { EditorPanelLayoutModel } from '../panels/createEditorPanelLayout'
import type { HistoryController } from './history'
import type { EditorPaneDefinition } from './editorRegistry'
import type { EditorResourceHandle, EditorResourceRegistry } from '../resources/editorResourceStore'
import type { AnyEditorResource, ProjectResourceServices } from '../resources/editorResources'
import type { EditorActionGroup } from './editorActions'
import type { RuntimeLocalActionInput } from './localActionSources'
import type { IdeLanguageClient } from '../lsp/ideLanguageClient'

export type EditorViewState = Record<string, unknown>

type EditorActionContext = RuntimeLocalActionInput & {
  session: EditorSession
}

export type EditorActionAdapter<State> = {
  getState: (viewState: EditorViewState, session?: EditorSession) => State
  writeState: (viewState: EditorViewState, state: State) => void
  createGroups: (context: EditorActionContext, state: State) => EditorActionGroup[]
  createSettingsGroups?: () => EditorActionGroup[]
}

export type EditorDefinition = EditorPaneDefinition

export type EditorDefinitionRegistry = {
  ensure?(kind: IdeTab['kind']): Promise<void>
  ensureRecovery?(draft: import('./editorTabRecovery').EditorRecoveryDraft): Promise<void>
  get(kind: IdeTab['kind']): EditorDefinition
  list(): EditorDefinition[]
}

export type EditorSessionFactoryContext = {
  tab: IdeTab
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
  readonly definition: EditorDefinition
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
