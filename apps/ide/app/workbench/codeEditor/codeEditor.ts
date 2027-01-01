import { editorCommands, runCommand, type EditorView } from '@salplabs/pegea'
import {
  copyToClipboard,
  cutToClipboard,
  hasSelection,
  pasteFromClipboard
} from '@salplabs/pegea/features'
import { CodeEditor } from './documentEditor'
import { editorMenu } from './menus'
import { OverviewStrip } from './overviewStrip'
import type {
  CodeEditorHandle,
  CodeEditorHost,
  CodeEditorOptions,
  CodeEditorSnapshot,
  EditorMenuGroup
} from './types'

class EditorHost implements CodeEditorHost {
  editor: CodeEditor | null = null
  /** Goes from one document to the next, because a new one costs more than all the rest. */
  private view: EditorView | undefined
  /** Beside the view, for as long as there is one. */
  private overview: OverviewStrip | undefined
  private element: HTMLElement | null = null
  private key: string | undefined
  private snapshot: CodeEditorSnapshot = { panels: null, error: null }
  private readonly listeners = new Set<(snapshot: CodeEditorSnapshot) => void>()
  handle: CodeEditorHandle

  constructor(private readonly options: CodeEditorOptions) {
    this.handle = this.createHandle()
  }

  readonly getSnapshot = (): CodeEditorSnapshot => this.snapshot

  subscribe(listener: (snapshot: CodeEditorSnapshot) => void): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  mount(element: HTMLElement): void {
    if (element !== this.element) this.disposeView()
    this.element = element
    this.handle = this.createHandle()
    this.open()
  }

  update(): void {
    const { editor, element, options } = this
    if (!element) return
    if (
      !editor ||
      editor.resource !== options.document?.() ||
      this.key !== options.input().documentKey
    )
      this.open()
    else editor.update()
  }

  close(): void {
    this.closeEditor()
    if (this.view) this.element!.style.visibility = 'hidden'
  }

  dispose(): void {
    this.disposeView()
    this.element = null
    this.listeners.clear()
  }

  contextMenuActions(): EditorMenuGroup[] {
    return this.editor ? editorMenu(this.editor) : []
  }

  private closeEditor(): void {
    const { editor } = this
    this.editor = null
    editor?.dispose()
  }

  private disposeView(): void {
    this.closeEditor()
    this.overview?.dispose()
    this.overview = undefined
    this.view?.dispose()
    this.view = undefined
    // The next editor in this element may be a studio, which would stay hidden.
    if (this.element) this.element.style.visibility = ''
  }

  private open(): void {
    const { element, options, view } = this
    this.closeEditor()
    this.key = options.input().documentKey
    let error: string | null = null
    try {
      // Touch screens have no room for it, and no pointer that is precise enough.
      if (!view && !options.input().isField && !matchMedia('(pointer: coarse)').matches)
        this.overview = new OverviewStrip(element!)
      this.editor = new CodeEditor(
        element!,
        options,
        options.document?.(),
        panels => this.publish({ ...this.snapshot, panels }),
        view
      )
      this.view = this.editor.view
      if (!view) this.overview?.show(this.view)
      element!.style.visibility = ''
    } catch (reason) {
      console.error(reason)
      this.disposeView()
      element!.replaceChildren()
      error = reason instanceof Error ? reason.message : String(reason)
    }
    if (error !== this.snapshot.error) this.publish({ panels: null, error })
  }

  private publish(snapshot: CodeEditorSnapshot): void {
    this.snapshot = snapshot
    for (const listener of this.listeners) listener(snapshot)
  }

  private createHandle(): CodeEditorHandle {
    const current = () => (this.handle === handle ? this.editor : null)
    const canCopy = () => {
      const editor = current()
      return !!editor && hasSelection(editor.view)
    }
    const isEditable = () => current()?.isReadOnly === false
    /** Does something with the text, unless there is no editor at the moment. */
    const withView = (run: (view: EditorView) => Promise<boolean>) => {
      const editor = current()
      return editor ? run(editor.view) : Promise.resolve(false)
    }
    const handle: CodeEditorHandle = {
      canFormat: () => !!current()?.commands.canFormat,
      format: scope => current()?.format(scope) ?? Promise.resolve(false),
      undo: () => current()?.undo(),
      redo: () => current()?.redo(),
      canUndo: () => !!current()?.canUndo,
      canRedo: () => !!current()?.canRedo,
      canCopySelection: canCopy,
      canCutSelection: () => isEditable() && canCopy(),
      canPasteClipboard: isEditable,
      selectAll: () => {
        const editor = current()
        if (editor) runCommand(editor.view, editorCommands.selectAll)
      },
      copySelection: () => withView(copyToClipboard),
      cutSelection: () => withView(cutToClipboard),
      pasteClipboard: () => withView(pasteFromClipboard),
      focusEditor: () => current()?.view.focus(),
      flush: () => current()?.resource?.flush() ?? Promise.resolve(),
      revealPosition: (line = 1, column = 1) => {
        const editor = current()
        if (!editor) return
        const { text } = editor.model
        const at = Math.max(0, Math.min(text.lines, line) - 1)
        editor.show(Math.min(text.lineEnd(at), text.lineStart(at) + Math.max(0, column - 1)))
      }
    }
    return handle
  }
}

/** Shows documents in an element, one after the other. */
export const createCodeEditor = (options: CodeEditorOptions): CodeEditorHost =>
  new EditorHost(options)
