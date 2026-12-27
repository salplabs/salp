import type { ContributedFileOpenOptions } from '@salpland/ide-core'
import type { LSPClient } from '@salpland/codemirror-lsp'
import type { LanguageServerConnection } from '@salpland/ide-runtime/protocol'
import type { EditorColorMode, EditorTheme } from '../codemirror/editorTheme'
import type { IdeTab } from './ideTabs'
import type { EditorTabRecovery } from './editorTabRecovery'
import type { EditorActionGroup } from './editorActions'
import type { EditorPanelCommandTarget } from '../panels/editorPanels'
import type { ControlGroup } from '../panels/controls'
import type { FooterHintApi } from '../panels/footerHints'
import type { FormatScope } from '../lsp/lspFormatting'
import type { IdeLspWorkspace } from '../lsp/ideLspWorkspace'
import type {
  EditorActionAdapter,
  EditorSession,
  EditorSessionFactoryContext,
  EditorSessionSetup,
  EditorViewState
} from './editorDefinitions'

export type EditorPaneHandle = {
  panels?: EditorPanelCommandTarget
  capabilities?: EditorPaneCapabilities
  /** Called synchronously before the tab is removed, while its pane is mounted. */
  beforeClose?: () => void
  /** Format the active selection, or the whole document when it is empty. */
  format?: (scope?: FormatScope) => Promise<boolean>
  canFormat?: () => boolean
  focusEditor?: () => void
  revealPosition?: (line?: number, column?: number, isCurrent?: () => boolean) => void
  flush?: () => void | Promise<void>
  /** Synchronous signal for unsubmitted or in-flight pane edits. */
  hasPendingEdits?: () => boolean
  /** Persist pane-local transient state without writing files to disk. */
  persistTransientState?: () => void | Promise<void>
  undo?: () => void
  redo?: () => void
  canUndo?: () => boolean
  canRedo?: () => boolean
  copySelection?: () => void | Promise<boolean>
  cutSelection?: () => void | Promise<boolean>
  pasteClipboard?: () => void | Promise<boolean>
  canCopySelection?: () => boolean
  canCutSelection?: () => boolean
  canPasteClipboard?: () => boolean
  selectAll?: () => void
  /** Revert the active pane through its resource-backed editor implementation. */
  revert?: () => void | Promise<boolean>
  reload?: () => void | Promise<void>
}

/** Feature modules augment capabilities without expanding the generic pane contract. */
// Module augmentation requires an interface; feature contracts provide its members.

export interface ContributedEditorCapabilities {}

export type EditorPaneCapabilities = ContributedEditorCapabilities & {
  viewport?: {
    setCameraView?: (view: import('~/shared/preview/previewContracts').PreviewCameraView) => void
    toggleProjection?: () => void
    frameAll?: () => void
    /** Fill the view with what is selected, or with everything. */
    frameSelection?: () => void
  }
  playback?: {
    step?: () => void | Promise<void>
    toggle?: () => void | Promise<void>
    stop?: () => void | Promise<void>
    reset?: () => void | Promise<void>
    seek?: (time: number) => void | Promise<void>
  }
  assetLinks?: {
    openSource?: () => void | Promise<void>
    openTexture?: () => void | Promise<void>
  }
}

/**
 * Services supplied by the workbench around a host-owned editor session.
 * Resource state is deliberately not part of this object; it lives on the
 * session created by TabHost.
 */
export type EditorPaneServices = {
  readonly: boolean
  colorMode?: EditorColorMode
  theme?: EditorTheme | null
  lspClient?: LSPClient | null
  /** Raw transport for Salp-only LSP requests used by visual editors. */
  lspConnection?: LanguageServerConnection | null
  lspWorkspace?: IdeLspWorkspace | null
  lspUri?: string | null
  fontSize: number
  tabSize: number
  /** Spaces per level in the project's files; null for tabs. */
  indentSpaces?: number | null
  parseJsonc?: (source: string) => Promise<unknown> | unknown
  onCursor: (payload: { line: number; column: number }) => void
}

export type EditorPaneEvent =
  | { type: 'state-change'; state: unknown }
  | { type: 'open-path'; path: string; preview?: boolean }
  | { type: 'open-source'; path: string }
  | {
      type: 'open-with'
      openerId: string
      path: string
      split?: boolean
      /** What the opener should show first, in the terms its feature contributes. */
      options?: ContributedFileOpenOptions
    }

export type EditorPaneActionBridge = {
  state: unknown
  actionGroups: EditorActionGroup[]
  footerHints?: FooterHintApi | null
  emit: (event: EditorPaneEvent, sessionId?: string) => void
}

export type EditorPaneRenderContext = EditorPaneServices & {
  tab: IdeTab
  session: EditorSession
  viewState: Record<string, unknown>
  actions: EditorPaneActionBridge
}

/** Feature-owned select controls shown beside the active editor's actions. */
export type EditorToolbarSelect = {
  id: string
  label: string
  value: string | null
  items: { label: string; value: string }[]
  select(value: string): void | Promise<void>
}

export type EditorPaneDefinition = {
  type: IdeTab['kind']
  toolbarControls?: (session: EditorSession, pane: EditorPaneHandle | null) => EditorToolbarSelect[]
  getProps: (context: EditorPaneRenderContext) => Record<string, unknown>
  createViewState: (tab: IdeTab) => EditorViewState
  createSession: (context: EditorSessionFactoryContext) => EditorSessionSetup
  /** Restore persisted records through this feature's cold tab factory. */
  recovery?: EditorTabRecovery
  actionAdapter: EditorActionAdapter<unknown>
  /** Static keyboard and mouse reference shown in the footer's controls dialog while this editor is active. */
  controls?: () => readonly ControlGroup[]
}
