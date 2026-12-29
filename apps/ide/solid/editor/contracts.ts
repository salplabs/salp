import type { AgentStatusTone } from '@salpland/ui'
import type { NativePaneServices } from './nativePane'
import type { EditorPanelsSnapshot } from '../../app/workbench/codeEditor/panels'
import type {
  FeatureTabMenuGroup,
  FeatureTabMenuMember,
  FeatureTabMenuSection
} from '../../app/workbench/editor/featureTabMenuTypes'

export type EditorMenuItem = {
  id: string
  label: string
  icon?: string
  disabled?: boolean
  checked?: boolean
  badge?: string
  badgeTone?: string
  tone?: string
  shortcuts?: string[]
  quick?: boolean
  children?: EditorMenuItem[][]
}
export type EditorTabSnapshot = {
  id: string
  label: string
  kind?: string
  title: string
  path: string
  icon: string
  color?: string
  backIcon?: string
  preview: boolean
  dirty: boolean
  saving: boolean
  /** What an agent thread needs. */
  status: { label: string; tone: AgentStatusTone; busy: boolean } | null
  selected: boolean
  menu: boolean
  collapsed: boolean
  count: number
}
export type EditorTabSection = {
  id: string
  group: {
    id: string
    label: string
    expanded: boolean
    count: number
    dirty: boolean
    color?: string
  } | null
  tabs: EditorTabSnapshot[]
}
export type EditorToolbarEntry = {
  id: string
  type: 'action' | 'search' | 'divider'
  title?: string
  icon?: string
  disabled?: boolean
  /** Visual emphasis is independent from controlled toggle semantics. */
  active?: boolean
  control?: 'button' | 'toggle'
  pressed?: boolean
  badge?: string
  badgeTone?: string
  tone?: string
  shortcuts?: string[]
  expanded?: boolean
  value?: string
  placeholder?: string
  /** Only an action with a submenu has it. It makes the items, so call it when the menu opens. */
  menu?: () => EditorMenuItem[][]
}
export type EditorToolbarGroup = {
  id: string
  label?: string
  placement: 'start' | 'end'
  entries: EditorToolbarEntry[]
}
export type EditorFeatureMenu = {
  open: boolean
  tabId: string
  group: boolean
  title: string
  path: string
  icon: string
  color?: string
  mode: 'connected' | 'features' | 'add-files'
  groups: FeatureTabMenuGroup[]
  selectedGroupId: string | null
  sections: FeatureTabMenuSection[]
  actions: EditorMenuItem[][]
  loading: boolean
  error: string | null
  status: string | null
  fileItems: FeatureTabMenuMember[]
  /** Open members of a regular tab group, unfiltered by the add-files query. */
  members?: FeatureTabMenuMember[]
  fileIcons?: Record<string, { icon: string; color?: string }>
  query: string
  filesLoading: boolean
  filesError: string | null
}
export type EditorGroupSnapshot = {
  id: string
  activeTabId: string | null
  focused: boolean
  sections: EditorTabSection[]
  canSplit: boolean
  toolbar: EditorToolbarGroup[]
  controls: {
    id: string
    label: string
    value: string | null
    items: { label: string; value: string }[]
  }[]
  featureMenu: EditorFeatureMenu | null
  rename: { id: string; name: string } | null
  dropHint: { label: string; icon: string; areaClass: string } | null
  /** `restoring`: saved tabs shown while the workspace restore loads them. */
  pane: 'file' | 'feature' | 'unsupported' | 'empty' | 'restoring'
  paneKey: string
  fontSize: number
}
export type EditorWorkspaceSnapshot = {
  groups: EditorGroupSnapshot[]
  focusedGroupId: string
  widths: readonly string[]
  minSplitPercent?: number
}
export type EditorGroupElements = {
  tabs: HTMLElement
  insertLine: HTMLElement
  content: HTMLElement
  pane: HTMLDivElement
}
type EditorTabEvent = 'mouseDown' | 'pointerDown' | 'click' | 'keyDown'
export type EditorCodeState = { panels: EditorPanelsSnapshot | null; error: string | null }
export type EditorGroupServices = NativePaneServices & {
  bind(elements: EditorGroupElements): () => void
  focus(): void
  select(tabId: string): void
  tabEvent(tabId: string, type: EditorTabEvent, event: MouseEvent | KeyboardEvent): void
  pin(tabId: string): void
  close(tabId: string): void
  toggleGroup(tabId: string): void
  split(): void
  openMenu(tabId: string, group?: boolean): void
  setMenuOpen(open: boolean): void
  runMenu(id: string): void
  runAction(id: string): void
  search(id: string, value: string): void
  searchKey(id: string, event: KeyboardEvent): void
  selectControl(id: string, value: string): void
  rename(name: string | null): void
  feature(
    command:
      | 'selectGroup'
      | 'selectFile'
      | 'changeGroup'
      | 'retry'
      | 'query'
      | 'addFile'
      | 'focusFile'
      | 'detachFile'
      | 'requestFileIcon',
    value?: string,
    tabId?: string
  ): void
  getCodeState(): EditorCodeState
  subscribeCode(listener: () => void): () => void
  codeMenu(): EditorMenuItem[][]
  runCodeMenu(id: string): void
  /** Where the caret is, or how much is selected. */
  codeDetail(): string | undefined
}
export type EditorWorkspaceServices = {
  group(id: string): EditorGroupServices | undefined
  /** Every group's width in percent, in order; only a committed layout persists. */
  setSplitLayout(layout: number[], commit?: boolean): void
  resetWidths(): void
}
