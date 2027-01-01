import type { Selection } from '@salplabs/pegea'
import type { HoverSection } from '@salplabs/pegea-lsp'
import type { ActionKeybind } from '~/shell/actions/actions'
import type { IdeLanguageClient } from '~/language/client/ideLanguageClient'
import type { DocumentResource } from '~/workbench/resources/editorResources'
import type { CodeEditor } from './documentEditor'
import type { EditorLanguage } from './editorLanguage'
import type { EditorPanelsSnapshot } from './panels'
import type { TexturePreviewResolver } from './texturePreviewKey'

export interface CodeEditorInput {
  /** The text of an editor without a document. */
  readonly modelValue?: string
  /** A new key means another document. */
  readonly documentKey?: string
  readonly language?: EditorLanguage
  readonly readonly?: boolean
  /** Supply the original client instance, never a reactive proxy. */
  readonly lspClient?: IdeLanguageClient | null
  readonly lspUri?: string | null
  readonly filePath?: string | null
  /** `base` keeps the file open for the server, without anything that the user sees. */
  readonly lspFeatureMode?: 'base' | 'interactive'
  readonly fontSize?: number
  readonly tabSize?: number
  /** Spaces that one level inserts, or null for a tab. */
  readonly indentSpaces?: number | null
  /** A field shows an expression in a form: no gutter, and as high as its text. */
  readonly isField?: boolean
  readonly features?: readonly EditorFeature[]
}

/** Adds something to an editor. It gets started again when the editor shows another document. */
export type EditorFeature = (editor: CodeEditor) => () => void

/** The text of a file, along with what the rest of the IDE knows about it. */
export type EditorDocumentResource = Pick<
  DocumentResource,
  'document' | 'history' | 'snapshot' | 'historyRestore' | 'undo' | 'redo' | 'markClean' | 'flush'
>

export interface TextViewState {
  textSelection?: Selection
  /** The first visible line, how much of it is hidden, and how far the text is to the left. */
  textScroll?: { line: number; offset: number; left: number }
}

/** Where an editor finds the state that it had before, and leaves its own. */
export interface ViewStatePort {
  saved(): { readonly textSelection?: unknown; readonly textScroll?: unknown }
  /** Hands over how to read the current state. The returned function has to run before the view goes. */
  connect(read: () => TextViewState): () => void
}

export interface CodeEditorOptions {
  input(): CodeEditorInput
  document?(): EditorDocumentResource | undefined
  viewState?(): ViewStatePort | undefined
  readonly texturePreview?: TexturePreviewResolver
  onModelValue?(value: string): void
  /** Both count from 1. */
  onCursor?(position: { line: number; column: number }): void
}

export interface CodeEditorSnapshot {
  readonly panels: EditorPanelsSnapshot | null
  readonly error: string | null
}

interface EditorMenuAction {
  id: string
  title: string
  icon: string
  disabled?: boolean
  /** Shown in the icon bar. */
  quick?: boolean
  /** The editor itself handles the key, and the menu only shows it. */
  defaultKeybind?: ActionKeybind
  run(): void
}
export type EditorMenuGroup = {
  id: string
  actions: EditorMenuAction[]
  submenu?: { title: string; icon: string }
}

/** Explains a position in addition to the server. */
export type HoverContribution = (
  position: number
) => Promise<HoverSection | null> | HoverSection | null

export interface CodeEditorHandle {
  canFormat(): boolean
  format(scope?: 'auto' | 'document'): Promise<boolean>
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
  focusEditor(): void
  flush(): Promise<void>
  /** Shows a place in the middle and puts the caret there, without the focus. Both count from 1. */
  revealPosition(line?: number, column?: number): void
}

/** Keeps an editor in an element, whichever document it shows. */
export interface CodeEditorHost {
  /** Shows the current document. An editor for another one goes, but the next one gets its view. */
  mount(element: HTMLElement): void
  /** Call it after the input or the document has changed. */
  update(): void
  /** Takes the document away, and hides the view until the next one is mounted. */
  close(): void
  dispose(): void
  /** The editor for the current document, while it is mounted. */
  readonly editor: CodeEditor | null
  getSnapshot(): CodeEditorSnapshot
  subscribe(listener: (snapshot: CodeEditorSnapshot) => void): () => void
  contextMenuActions(): EditorMenuGroup[]
  /** What the IDE can do with the editor. Every mount has its own, which later ones do not affect. */
  readonly handle: CodeEditorHandle
}
