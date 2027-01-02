import type { LanguageServerConnection } from '@salplabs/ide-runtime/protocol'
import type { AppLanguageClient } from '~/language/client/appLanguageClient'
import type { FooterHint } from '~/workbench/editorPanels/footerHints'
import type { EditorActionGroup } from './editorActions'
import type { EditorPaneEvent, EditorPaneHandle, SourcePosition } from './editorRegistry'
import type { HistoryController } from './history'
import type { EditorGroup, EditorGroupStore } from '~/workbench/tabs/editorGroups'
import type { EditorTab } from '~/workbench/tabs/editorTabs'
import type { EditorTabCommand } from './tabCommands'
import type { EditorCatalog } from './editorCatalog'
import type { TabHost } from './tabHost'

/** What an editor group gets from the workspace. */
export type EditorGroupInput = {
  /** The group as published. Commands ask the store, which changes first. */
  readonly group: EditorGroup
  readonly tabs: readonly EditorTab[]
  /** The files that were open last in the project, newest first. */
  recentFiles(): readonly string[]
  editors: EditorCatalog
  store: EditorGroupStore
  readonly focused: boolean
  /** Whether the tab that activates now was opened without taking the keyboard focus. */
  preservesFocus(): boolean
  readonly lspClient: AppLanguageClient | null
  readonly lspConnection: LanguageServerConnection | null
  readonly toFileUri: ((path: string) => string) | null
  readonly canSplit: boolean
  canSplitTab(tabId: string): boolean
  readonly otherGroups: readonly { id: string; label: string }[]
  readonly fontSize: number
  readonly tabSize: number
  /** Spaces per level in the project's files; null for tabs. */
  readonly indentSpaces: number | null
  /** Optional path → tab icon (Bridge fileDefinition / pack color). */
  resolveFileIcon: ((path: string) => { icon: string; color?: string }) | null
  /** The sessions of all tabs in the window. */
  tabHost: TabHost
}

/** What an editor group asks the workspace to do. */
export type EditorGroupActions = {
  focus(): void
  activateTab(tabId: string): void
  /** Runs a command that selects a tab, so that the workspace can prepare for it. */
  selectTab(select: () => void): void
  pin(tabId: string): void
  unpin(tabId: string): void
  requestClose(tabId: string): void
  requestCloseMany(tabIds: readonly string[]): void
  updateCursor(cursor: { line: number; column: number }): void
  splitRight(): void
  moveTab(move: {
    tabId: string
    toGroupId: string
    index?: number
    targetTabGroupId?: string | null
  }): void
  groupTab(pair: { tabId: string; targetTabId: string }): void
  splitTab(split: { tabId: string; side: 'before' | 'after' }): void
  openPath(file: { path: string; preview?: boolean; targetGroupId?: string }): void
  openSource(path: string, position?: SourcePosition): void
  openWith(request: Omit<Extract<EditorPaneEvent, { type: 'open-with' }>, 'type'>): void
  revealPath(path: string): void
  setHints(hints: FooterHint[]): void
}

/** An editor group as the commands of the workspace use it. */
export type MountedGroup = {
  /** The commands of the editor that shows, or null until it has connected. */
  handle(): EditorPaneHandle | null
  /** The same for running one. Null as soon as the tab is gone. */
  handleNow(): EditorPaneHandle | null
  /** Whether the tab that shows must not change its file. */
  isReadonly(): boolean
  /** Waits for the editor if it hasn't connected, as long as its tab shows. */
  focusEditor(): void
  /** Waits like `focusEditor`, while `isCurrent` doesn't say otherwise. */
  revealPosition(line?: number, column?: number, isCurrent?: () => boolean): void
  history: HistoryController
  toolbar(): EditorActionGroup[]
  footerHints(): FooterHint[]
  canOpenTabMenu(): boolean
  openTabMenu(): boolean
  canRunTabCommand(command: EditorTabCommand): boolean
  runTabCommand(command: EditorTabCommand): boolean
}
