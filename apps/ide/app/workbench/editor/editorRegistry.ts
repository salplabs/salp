import type { ContributedFileOpenOptions } from '@salplabs/ide-core'
import type { LanguageServerConnection } from '@salplabs/ide-runtime/protocol'
import type { EditorTab } from '~/workbench/tabs/editorTabs'
import type { EditorPanelCommandTarget } from '~/workbench/editorPanels/editorPanels'
import type { FooterHintApi } from '~/workbench/editorPanels/footerHints'
import type { AppLanguageClient } from '~/language/client/appLanguageClient'
import type { EditorSessionSetup, EditorViewState, PaneSession } from './editorDefinitions'

/** A place in a text. Lines and characters are counted from 0. */
export interface SourcePosition {
  readonly line: number
  readonly character: number
}

export type EditorPaneHandle = {
  panels?: EditorPanelCommandTarget
  capabilities?: EditorPaneCapabilities
  /** Called synchronously before the tab is removed, while its pane is mounted. */
  beforeClose?: () => void
  /** Format the active selection, or the whole document when it is empty. */
  format?: (scope?: 'auto' | 'document') => Promise<boolean>
  canFormat?: () => boolean
  focusEditor?: () => void
  revealPosition?: (line?: number, column?: number, isCurrent?: () => boolean) => void
  flush?: () => void | Promise<void>
  /**
   * Whether the pane has input that its file doesn't have yet. If no file takes the input, as with a
   * draft, this stays true after `flush`, and closing the tab asks the user first.
   */
  hasPendingEdits?: () => boolean
  /**
   * That input as text, if no file takes it. After the user agreed to discard it, other input makes
   * the question appear again.
   */
  inputNow?: () => string
  /** Persist pane-local transient state without writing files to disk. */
  persistTransientState?: () => void | Promise<void>
  /**
   * Release drawing targets that the next frame can recreate. Return the bytes retained by
   * the hidden pane besides its document, DOM elements and visible canvases.
   */
  park?: () => number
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

/**
 * How an action reaches the editor that shows, which connects after the action was made and can be
 * replaced. Gives null while there is none.
 */
export type PaneCommands = () => EditorPaneHandle | null

/** Feature modules augment capabilities without expanding the generic pane contract. */
// Module augmentation requires an interface; feature contracts provide its members.

export interface ContributedEditorCapabilities {}

export type EditorPaneCapabilities = ContributedEditorCapabilities & {
  viewport?: {
    setCameraView?: (view: import('~/workbench/preview/previewContracts').PreviewCameraView) => void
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
  lspClient?: AppLanguageClient | null
  /** Raw transport for Salp-only LSP requests used by visual editors. */
  lspConnection?: LanguageServerConnection | null
  lspUri?: string | null
  fontSize: number
  tabSize: number
  /** Spaces per level in the project's files; null for tabs. */
  indentSpaces?: number | null
  onCursor: (payload: { line: number; column: number }) => void
}

export type EditorPaneEvent<State = unknown> =
  | { type: 'state-change'; state: State }
  | { type: 'open-path'; path: string; preview?: boolean }
  | { type: 'open-source'; path: string; position?: SourcePosition }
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
  footerHints?: FooterHintApi | null
  emit: (event: EditorPaneEvent, sessionId?: string) => void
}

export type EditorPaneRenderContext<
  Tab extends EditorTab = EditorTab,
  Setup extends EditorSessionSetup = EditorSessionSetup,
  View extends EditorViewState = EditorViewState,
  State = unknown
> = EditorPaneServices & {
  tab: Tab
  session: PaneSession<Tab, Setup, View>
  viewState: View
  /** The pane itself has `emit`. */
  actions: Omit<EditorPaneActionBridge, 'emit' | 'state'> & { state: State | null }
}

/** Feature-owned select controls shown beside the active editor's actions. */
export type EditorToolbarSelect = {
  id: string
  label: string
  value: string | null
  items: { label: string; value: string }[]
  select(value: string): void | Promise<void>
}
