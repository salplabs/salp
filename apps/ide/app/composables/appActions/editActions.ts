import type { IdeAction } from '~/utils/actions'
import { HISTORY_KEYBINDS } from '~/utils/historyKeybinds'
import { isContentEditableTarget, runBrowserEditCommand, selectAllUiInput } from '~/utils/keyboard'
import type { NotificationSink } from '~/utils/notifications'
import type { SidebarClipboardTarget } from '~/shared/sidebarHost'
import type { HistoryController } from '~/workbench/editor/history'
import type { Accessor } from '@solidjs/signals'
import { inProject, editorAvailable as availableIn, type ActiveEditorOptions } from './activeEditor'
import type { BrowserInput } from './browserInput'
import { reportFailure } from './reportFailure'

export interface EditActionOptions extends ActiveEditorOptions {
  /** The focused sidebar view that owns Cut, Copy and Paste, if any. */
  clipboardTarget?: Accessor<SidebarClipboardTarget | null>
  workspaceHistory?: (direction: 'undo' | 'redo') => HistoryController | undefined
  toast: NotificationSink
  /** Show the Search view (seeded with the current selection). */
  findInFiles: () => void
}

/** Undo, clipboard, format and search. A focused text field or sidebar view goes before the editor. */
export function editActions(
  options: EditActionOptions,
  { currentInputTarget, browserCopyAvailable }: BrowserInput
): IdeAction[] {
  const { editor, toast, findInFiles } = options
  const editorAvailable = availableIn(options)
  const clipboardTarget = () => options.clipboardTarget?.() ?? null

  const historyFor = (direction: 'undo' | 'redo') =>
    options.workspaceHistory?.(direction) ?? editor()?.getHistoryController?.()

  async function moveHistory(direction: 'undo' | 'redo') {
    if (runBrowserEditCommand(direction)) return
    await reportFailure(toast, `Could not ${direction}`, () => historyFor(direction)?.[direction]())
  }

  function selectAllActiveTarget() {
    if (typeof document === 'undefined') return
    if (runBrowserEditCommand('selectAll')) return
    const active = document.activeElement
    if (!active) return
    if (selectAllUiInput(active)) return

    if (isContentEditableTarget(active)) {
      const editorGroup = active.closest('[data-salp-editor-group]')
      if (editorGroup) {
        editor()?.selectAll?.()
        return
      }
      try {
        document.execCommand('selectAll')
      } catch {
        // Some webviews disable execCommand for generic contenteditable nodes.
      }
      return
    }

    editor()?.selectAll?.()
  }

  return [
    {
      id: 'work.undo',
      title: 'Undo',
      category: 'Edit',
      menuGroup: 'Edit',
      icon: 'i-lucide-undo-2',
      defaultKeybind: HISTORY_KEYBINDS.undo,
      when: ctx => !!ctx.inputFocused || editorAvailable(ctx),
      disabled: () => !currentInputTarget() && !historyFor('undo')?.canUndo,
      menuSection: 'History',
      run: () => {
        void moveHistory('undo')
      }
    },
    {
      id: 'work.redo',
      title: 'Redo',
      category: 'Edit',
      menuGroup: 'Edit',
      icon: 'i-lucide-redo-2',
      defaultKeybind: HISTORY_KEYBINDS.redo,
      when: ctx => !!ctx.inputFocused || editorAvailable(ctx),
      disabled: () => !currentInputTarget() && !historyFor('redo')?.canRedo,
      menuSection: 'History',
      run: () => {
        void moveHistory('redo')
      }
    },
    {
      id: 'work.selectAll',
      title: 'Select All',
      category: 'Edit',
      menuGroup: 'Edit',
      menuSection: 'Clipboard',
      icon: 'i-lucide-text-select',
      defaultKeybind: { key: 'a', primary: true },
      run: selectAllActiveTarget
    },
    {
      id: 'work.copy',
      title: 'Copy',
      category: 'Edit',
      menuGroup: 'Edit',
      menuSection: 'Clipboard',
      icon: 'i-lucide-copy',
      defaultKeybind: { key: 'c', primary: true },
      when: ctx =>
        !!clipboardTarget() ||
        !!ctx.browserCopyAvailable ||
        !!ctx.inputFocused ||
        (editorAvailable(ctx) && ctx.editorFocused !== false),
      disabled: () => {
        const target = clipboardTarget()
        if (target) return !target.canCopy
        return (
          !browserCopyAvailable() &&
          (currentInputTarget() ? !currentInputTarget()!.canCopy : !editor()?.canCopySelection?.())
        )
      },
      run: () => {
        const target = clipboardTarget()
        if (target) return target.copy()
        if (!runBrowserEditCommand('copy')) void editor()?.copySelection?.()
      }
    },
    {
      id: 'work.cut',
      title: 'Cut',
      category: 'Edit',
      menuGroup: 'Edit',
      menuSection: 'Clipboard',
      icon: 'i-lucide-scissors',
      defaultKeybind: { key: 'x', primary: true },
      when: ctx =>
        !!clipboardTarget() ||
        !!ctx.inputFocused ||
        (editorAvailable(ctx) && ctx.editorFocused !== false),
      disabled: () => {
        const target = clipboardTarget()
        if (target) return !target.canCopy
        return currentInputTarget() ? !currentInputTarget()!.canCut : !editor()?.canCutSelection?.()
      },
      run: () => {
        const target = clipboardTarget()
        if (target) return target.cut()
        if (!runBrowserEditCommand('cut')) void editor()?.cutSelection?.()
      }
    },
    {
      id: 'work.paste',
      title: 'Paste',
      category: 'Edit',
      menuGroup: 'Edit',
      menuSection: 'Clipboard',
      icon: 'i-lucide-clipboard-paste',
      defaultKeybind: { key: 'v', primary: true },
      when: ctx =>
        !!clipboardTarget() ||
        !!ctx.inputFocused ||
        (editorAvailable(ctx) && ctx.editorFocused !== false),
      disabled: () => {
        const target = clipboardTarget()
        if (target) return !target.canPaste
        return currentInputTarget()
          ? !currentInputTarget()!.canPaste
          : !editor()?.canPasteClipboard?.()
      },
      run: () => {
        const target = clipboardTarget()
        if (target) return target.paste()
        if (!runBrowserEditCommand('paste')) void editor()?.pasteClipboard?.()
      }
    },
    {
      id: 'work.format',
      title: 'Format',
      category: 'Edit',
      menuGroup: 'Edit',
      menuSection: 'Format',
      icon: 'i-lucide-align-justify',
      keywords: ['format', 'json', 'document', 'selection', 'range'],
      defaultKeybind: { key: 'f', shift: true, alt: true },
      requiresEditorFocus: true,
      when: inProject,
      disabled: () => !editor()?.canFormat?.(),
      run: () => {
        void editor()?.format?.()
      }
    },
    {
      id: 'work.findInProject',
      title: 'Find in Files…',
      category: 'Edit',
      menuGroup: 'Edit',
      menuSection: 'Search',
      icon: 'i-lucide-text-search',
      defaultKeybind: { key: 'f', primary: true, shift: true },
      when: inProject,
      run: () => findInFiles()
    }
  ]
}
