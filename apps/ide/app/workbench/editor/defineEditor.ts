import type { EditorFileCategory } from '~/files/editorDefaults'
import type { Accessor, Component } from 'solid-js'
import type { FileOpenerDefinition } from '~/files/fileOpeners'
import type { AppActionGroup } from '~/shell/actions/actions'
import type { SessionDefinition, EditorSessionSetup, EditorViewState } from './editorDefinitions'
import type { PaneModel, PaneStatus, TextPane } from './editorPane'
import type { EditorTab } from '~/workbench/tabs/editorTabs'
import type { PaneContent, SessionPane } from './paneInput'
import type { TabDefinition } from './tabDefinition'

/** What the app knows about an editor from the start, and how to get the rest. */
export type EditorDefinition<Tab extends EditorTab = EditorTab> = {
  kind: Tab['kind']
  /** Shared by the group, closed on hide after flushing, or kept within the window's budget. */
  paneLifetime: 'shared' | 'close' | 'keep'
  tab: EditorTab extends Tab ? TabDefinition : TabDefinition<Tab>
  /** Settings order is independent of the order of the Open With menu. */
  categories?: readonly EditorFileCategory[]
  /** The entries of this editor in "Open with". */
  openers?: readonly FileOpenerDefinition[]
  /**
   * The category of its commands. They get a page with this title in the keybinding settings, which
   * editors can share.
   */
  keybindings?: string
  /** Commands that the settings know before the editor has loaded. */
  commands?(): readonly AppActionGroup[]
} & (
  | {
      /** Loads the rest when the editor first opens. */
      load(): Promise<EditorParts<Tab>>
      parts?: undefined
    }
  | {
      /** The rest, for an editor that is small enough to be there from the start. */
      parts: EditorParts<Tab>
      load?: undefined
    }
)

/** The sessions of an editor and how they show. */
export type EditorParts<Tab extends EditorTab = EditorTab> = { session: SessionDefinition<Tab> } & (
  | {
      /** Connects a session to what the component needs. Runs when the group shows it. */
      createPane(pane: SessionPane<Tab>): PaneContent
      /** Gets the model that the pane creates, see `editorParts`. */
      component: PaneComponent<PaneModel>
      createText?: undefined
    }
  | {
      /** For the text editor. The workbench shows the text itself. */
      createText(pane: SessionPane<Tab>): Accessor<TextPane | PaneStatus>
      createPane?: undefined
      component?: undefined
    }
)

type PaneComponent<Model> = Component<{ model: Model }> & {
  /** Fetches its code before it shows. */
  preload?(): Promise<unknown>
}

/** Only the catalog needs a common type for editors with different models. */
export function editorParts<
  Tab extends EditorTab,
  Setup extends EditorSessionSetup,
  View extends EditorViewState,
  State,
  Model extends PaneModel
>(parts: {
  session: SessionDefinition<Tab, Setup, View, State>
  createPane: (pane: NoInfer<SessionPane<Tab, Setup, View, State>>) => PaneContent<NoInfer<Model>>
  component: PaneComponent<Model>
}): EditorParts<Tab> {
  return parts as unknown as EditorParts<Tab>
}

type TabOf<Kind extends EditorTab['kind']> = Extract<EditorTab, { kind: Kind }>

/** Describes an editor for the list in `app/features/editors.ts`. */
export function defineEditor<Kind extends EditorTab['kind']>(
  definition: { kind: Kind } & EditorDefinition<TabOf<NoInfer<Kind>>>
): EditorDefinition<TabOf<NoInfer<Kind>>> {
  return definition
}
