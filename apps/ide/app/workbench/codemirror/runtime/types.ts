import type { Extension } from '@codemirror/state'
import type { LSPClient } from '@salpland/codemirror-lsp'
import type { EditorLanguage } from '../editorLanguage'
import type { EditorColorMode, EditorTheme } from '../editorTheme'
import type { EditorPanelsSnapshot } from '../editorPanels'
import type { FormatScope } from '../../lsp/lspFormatting'
import type { CodeMirrorHistoryResource } from '../codeMirrorHistoryAdapter'

export type CodeMirrorRuntimeInput = {
  modelValue: string
  documentKey?: string
  language?: EditorLanguage
  readonly?: boolean
  singleLine?: boolean
  colorMode?: EditorColorMode
  theme?: EditorTheme | null
  /** Supply the original client instance, never a reactive proxy. */
  lspClient?: LSPClient | null
  lspUri?: string | null
  filePath?: string | null
  lspFeatureMode?: 'base' | 'interactive'
  fontSize?: number
  tabSize?: number
  /** Spaces one level inserts; tabs when null or unset. */
  indentSpaces?: number | null
  boundToDocumentResource?: boolean
  extensions?: Extension[]
}

type CodeMirrorSourceCommit = {
  historyGroup?: string
  deferParse?: boolean
  /** CodeMirror selection JSON before and after this edit, restored by undo/redo. */
  selections?: { selectionBefore: unknown; selectionAfter: unknown }
}

/** Stable adapter identity for one canonical resource; it never owns its lifetime. */
export interface CodeMirrorDocumentPort extends CodeMirrorHistoryResource {
  readonly identity: string
  source(): string
  loading(): boolean
  dirty(): boolean
  /** Detect canonical edits that return to the same text within one adapter turn. */
  revision?(): number
  /** Set while the current source was restored by undo/redo; the active view restores `selection`. */
  historyRestore?(): { readonly selection?: unknown } | undefined
  commitSource(source: string, options?: CodeMirrorSourceCommit): Promise<unknown>
  markClean(): void
  flush(): Promise<void>
}

export type CodeMirrorViewState = {
  textSelection?: unknown
  textScroll?: { top: number; left: number }
}

export type CodeMirrorViewStatePort = {
  selection(): unknown
  scroll(): { top?: number; left?: number } | undefined
  /** Hands over how to read the current state. The returned function has to run before the view goes. */
  connect(read: () => CodeMirrorViewState): () => void
}

export type CodeMirrorRuntimeSnapshot = {
  panels: EditorPanelsSnapshot | null
  error: string | null
}
type CodeMirrorMenuAction = {
  id: string
  title: string
  icon: string
  disabled?: boolean
  /** Shown in the icon bar; CodeMirror's keymap owns the key, the menu only shows it. */
  quick?: boolean
  defaultKeybind?: import('../../../utils/actions').ActionKeybind
  run(context?: { target?: unknown }): void
}
export type CodeMirrorMenuGroup = { id: string; actions: CodeMirrorMenuAction[] }

export type CodeMirrorRuntimeOptions = {
  input(): CodeMirrorRuntimeInput
  document?(): CodeMirrorDocumentPort | undefined
  viewState?(): CodeMirrorViewStatePort | undefined
  texturePreview?: (texture: string) => Promise<string | null>
  onModelValue?(value: string): void
  onCursor?(value: { line: number; column: number }): void
  onDirty?(dirty: boolean): void
}

export type CodeMirrorEditorHandle = {
  canFormat(): boolean
  format(scope?: FormatScope): Promise<boolean>
  undo(): void
  redo(): void
  canUndo(): boolean
  canRedo(): boolean
  canCopySelection(): boolean
  canCutSelection(): boolean
  canPasteClipboard(): boolean
  selectAll(): void
  copySelection(): Promise<boolean>
  cutSelection(): Promise<boolean>
  pasteClipboard(): Promise<boolean>
  isDirty(): boolean
  markClean(): void
  focusEditor(): void
  flush(): Promise<void>
  /** Submit view edits synchronously without waiting on parsing or writing files. */
  persistTransientState(): void
  hasPendingEdits(): boolean
  revealPosition(line?: number, column?: number): void
}

export type CodeMirrorRuntime = {
  mount(element: HTMLElement): void
  /** Adapters call after an input or canonical resource observation changes. */
  update(): void
  dispose(): void
  getSnapshot(): CodeMirrorRuntimeSnapshot
  subscribe(listener: (snapshot: CodeMirrorRuntimeSnapshot) => void): () => void
  contextMenuActions(): CodeMirrorMenuGroup[]
  readonly handle: CodeMirrorEditorHandle
}

export function normalizeRuntimeInput(input: CodeMirrorRuntimeInput) {
  return {
    ...input,
    language: input.language ?? 'plaintext',
    readonly: input.readonly ?? false,
    singleLine: input.singleLine ?? false,
    theme: input.theme ?? null,
    lspClient: input.lspClient ?? null,
    lspUri: input.lspUri ?? null,
    filePath: input.filePath ?? null,
    lspFeatureMode: input.lspFeatureMode ?? 'interactive',
    fontSize: input.fontSize ?? 13,
    tabSize: input.tabSize ?? 4,
    indentSpaces: input.indentSpaces ?? null,
    boundToDocumentResource: input.boundToDocumentResource ?? true
  }
}
export type ResolvedCodeMirrorInput = ReturnType<typeof normalizeRuntimeInput>
