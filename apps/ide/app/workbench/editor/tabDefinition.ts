import type {
  EditorRecoveryDraft,
  RestoredTabInput,
  SerializedEditorTab
} from '~/workbench/tabs/editorTabRecovery'
import type { IdeTab } from '~/workbench/tabs/ideTabs'

/** The same for all tabs of an editor, or a function of the tab. */
type PerTab<Tab, Value> = Value | { of(tab: Tab): Value }['of']

type Field<Tab> = keyof Tab & string

/**
 * What the workbench has to know about the tabs of an editor before it has loaded. A tab itself is
 * plain data. `tabs.ts` reads these definitions, and everybody else asks there.
 */
export type TabDefinition<Tab extends IdeTab = any> = {
  icon: PerTab<Tab, string>
  /** Match the full view in this pane or in the entire workspace. Defaults to kind and path. */
  reuse?: 'view' | 'workspace'
  /** Refresh the contents of a reused view without changing its ID or pin. */
  refresh?(tab: Tab, incoming: Tab): void
  /** Used for a new tab when opening it without a title. */
  defaultTitle?: string
  /** Titles are `Prefix · file name` with it. The tab bar shows both parts separately. */
  titlePrefix?: PerTab<Tab, string>
  /** Whether the editor can change files. */
  editable?: PerTab<Tab, boolean>
  /** Whether the menu of the tab has "Reload Preview". */
  reloadable?: PerTab<Tab, boolean>
  /** Whether fields of the editor ask the language server about the file of the tab. */
  languageSource?: boolean
  /** False if the tab keeps no file open. Only such a tab can have an empty path. */
  keepsFile?: false
  /** False if the tab stays as it is when its file is moved or deleted. */
  followsFile?: false
  /** Keeps the session when a file moves. All resources of the session have to follow the file. */
  keepsSessionOnRename?: boolean
  /** Fields with the paths of other files that the editor edits with the one at `path`. */
  paths?: readonly Field<Tab>[]
  /** Other fields that make it another view, which has its own session. */
  view?: readonly Field<Tab>[]
  /** The field with the file that the tab stands for in a tab group, if it has one. */
  memberPath?: Field<Tab>
  /**
   * Creates the tab again after a restart or for a saved group, from what was stored of it. Without
   * this, tabs close with the window.
   */
  restore?(input: RestoredTabInput, stored: SerializedEditorTab): Tab | null
  /** Creates a tab for unsaved work that has none, if this is its editor. */
  openDraft?(draft: EditorRecoveryDraft): Tab | null
  /** What saved groups keep in addition to `view` and `paths`. */
  saved?(tab: Tab): SerializedEditorTab
}
