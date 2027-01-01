import { createEffect, createMemo, onCleanup, untrack } from '@solidjs/signals'
import type { EditorSession } from '~/workbench/editor/editorDefinitions'
import type { EditorPaneHandle } from '~/workbench/editor/editorRegistry'
import { useEditorSessionBinding } from '~/workbench/editor/editorSessionContext'
import { claimFocus } from '~/workbench/editor/openingFocus'
import type { EditorPaneBinding } from '~/workbench/editor/paneInput'
import { retainReadonlyResourcePath } from '~/workbench/resources/resourceAccess'
import { createSessionPane, type SessionPaneInput } from './sessionPane'

export type EditorPaneInput = SessionPaneInput & {
  readonly focused: boolean
  binding: EditorPaneBinding
}

/**
 * The pane of an editor group or of a studio, with the commands of the editor that it shows. What
 * comes before the editor has connected waits for it, such as the focus.
 */
export function createEditorPane(input: EditorPaneInput): EditorPaneHandle {
  createEffect(
    () => ({ path: input.tab?.path, readonly: input.services.readonly }),
    ({ path, readonly }) => {
      if (path && readonly) return retainReadonlyResourcePath(path)
    }
  )
  const { key, active, pane } = createSessionPane(input)
  createEffect(pane, pane => input.binding.showPane(pane))
  onCleanup(() => input.binding.showPane(null))

  /** The commands of the editor, for what is shown about them. */
  const handle = createMemo(() => active()?.handle() ?? null)
  /** The same for running one. Null as soon as the tab is gone. */
  const handleNow = () =>
    untrack(() => {
      const opened = active()
      return opened?.isCurrentNow() ? opened.handle() : null
    })
  const sessionNow = () =>
    untrack(() => {
      const { tab } = input
      const session = tab && input.tabHost.get(tab.id, tab)
      return session && input.isCurrentTab(session.tab) ? session : null
    })
  const history = useEditorSessionBinding(input.session.session, sessionNow)

  type Waiting = {
    key: string
    mayFocus?(): boolean
    reload?: { session: EditorSession | null }
    reveal?: { line?: number; column?: number; isCurrent?(): boolean }
  }
  let waiting: Waiting | null = null
  /** For when the editor connects. Leaving the tab drops it, so a later visit does none of it. */
  const wait = (request: Omit<Waiting, 'key'>) => {
    const current = untrack(key)
    waiting = { ...(waiting?.key === current ? waiting : null), ...request, key: current }
  }
  createEffect(
    () => ({ handle: handle(), key: key(), focused: input.focused }),
    ({ handle, key, focused }) => {
      if (waiting?.key !== key) waiting = null
      if (!waiting) return
      if (!focused) delete waiting.reveal
      if (!handle) return
      const { mayFocus, reload, reveal } = waiting
      waiting = null
      if (focused && mayFocus?.()) handle.focusEditor?.()
      if (
        reload &&
        (!reload.session || reload.session === sessionNow()) &&
        input.isShown?.() !== false
      )
        void handle.reload?.()
      if (reveal && reveal.isCurrent?.() !== false)
        handle.revealPosition?.(reveal.line, reveal.column)
    }
  )
  onCleanup(() => (waiting = null))

  const isReadonly = () => input.services.readonly
  /** Commands that change the file. */
  const edits = () => (isReadonly() ? null : handle())
  const editsNow = () => (isReadonly() ? null : handleNow())
  return {
    get panels() {
      return handle()?.panels
    },
    get capabilities() {
      return handle()?.capabilities
    },
    beforeClose: () => handleNow()?.beforeClose?.(),
    get format() {
      return editsNow()?.format
    },
    get canFormat() {
      return edits()?.canFormat
    },
    focusEditor() {
      const current = handleNow()
      if (!current) wait({ mayFocus: claimFocus() })
      else if (current.focusEditor) current.focusEditor()
      else untrack(() => input.binding.elements())?.pane.focus()
    },
    revealPosition(line, column, isCurrent) {
      if (isCurrent?.() === false) return
      const current = handleNow()
      if (current) current.revealPosition?.(line, column)
      else wait({ reveal: { line, column, isCurrent } })
    },
    flush: () => handleNow()?.flush?.(),
    hasPendingEdits: () => handleNow()?.hasPendingEdits?.() ?? false,
    persistTransientState: () => handleNow()?.persistTransientState?.(),
    get heldBytes() {
      const current = handleNow()
      // While the editor loads, nobody knows yet whether it can stay.
      return current ? current.heldBytes : () => 0
    },
    undo: () => {
      if (isReadonly()) return
      const current = handleNow()
      if (current?.undo) current.undo()
      else void history.undo()
    },
    redo: () => {
      if (isReadonly()) return
      const current = handleNow()
      if (current?.redo) current.redo()
      else void history.redo()
    },
    canUndo: () => !isReadonly() && Boolean(handle()?.canUndo?.() || history.canUndo()),
    canRedo: () => !isReadonly() && Boolean(handle()?.canRedo?.() || history.canRedo()),
    get copySelection() {
      return handleNow()?.copySelection
    },
    get cutSelection() {
      return editsNow()?.cutSelection
    },
    get pasteClipboard() {
      return editsNow()?.pasteClipboard
    },
    get canCopySelection() {
      return handle()?.canCopySelection
    },
    get canCutSelection() {
      return edits()?.canCutSelection
    },
    get canPasteClipboard() {
      return edits()?.canPasteClipboard
    },
    get selectAll() {
      return handleNow()?.selectAll
    },
    get revert() {
      return editsNow()?.revert
    },
    reload() {
      if (input.isShown?.() === false) return
      const current = handleNow()
      if (current) return current.reload?.()
      wait({ reload: { session: sessionNow() } })
    }
  }
}
