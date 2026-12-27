import { EditorView } from '@codemirror/view'
import {
  findReferences,
  jumpToDefinition,
  LSPPlugin,
  type LSPClient
} from '@salpland/codemirror-lsp'
import { canFormatDocument, formatDocument } from '../../lsp/lspFormatting'
import { runSalpCodeAction, runSalpRename } from '../../lsp/lspDocumentFeatures'
import type { CodeMirrorContext } from './context'
import type { CodeMirrorMenuGroup } from './types'
import type { EditorClipboard } from './clipboard'
import { editorMenuContributions } from '../editorMenuContributions'

/** Semantic commands are resolved into framework-specific menus by the host. */
export function createEditorActions(
  context: CodeMirrorContext,
  clipboard: EditorClipboard,
  runSharedHistory: (direction: 'undo' | 'redo') => void
) {
  const canUndoNow = () =>
    context.standalone() ? !!context.view : (context.document?.history.canUndo ?? false)
  const canRedoNow = () =>
    context.standalone() ? !!context.view : (context.document?.history.canRedo ?? false)
  const lspCapability = (name: Parameters<LSPClient['hasCapability']>[0]) => {
    const view = context.view
    return view ? LSPPlugin.get(view)?.client.hasCapability(name) === true : false
  }
  const contextEditor = (target?: { target?: unknown }) =>
    target?.target instanceof EditorView ? target.target : context.view
  const { hasSelection, selectAll, copyOrCut, paste: pasteClipboard } = clipboard
  return {
    canUndoNow,
    canRedoNow,
    contextMenuActions(): CodeMirrorMenuGroup[] {
      const view = context.view
      if (!view) return []
      const groups: CodeMirrorMenuGroup[] = [
        {
          id: 'editor-history',
          actions: [
            {
              id: 'editor.undo',
              quick: true,
              defaultKeybind: { key: 'z', primary: true },
              title: 'Undo',
              icon: 'i-lucide-undo-2',
              disabled: !canUndoNow(),
              run: () => {
                runSharedHistory('undo')
              }
            },
            {
              id: 'editor.redo',
              quick: true,
              defaultKeybind: { key: 'z', primary: true, shift: true },
              title: 'Redo',
              icon: 'i-lucide-redo-2',
              disabled: !canRedoNow(),
              run: () => {
                runSharedHistory('redo')
              }
            }
          ]
        },
        {
          id: 'editor-edit',
          actions: [
            {
              id: 'editor.cut',
              quick: true,
              defaultKeybind: { key: 'x', primary: true },
              title: 'Cut',
              icon: 'i-lucide-scissors',
              disabled: !hasSelection() || view.state.readOnly,
              run: () => {
                void copyOrCut('cut')
              }
            },
            {
              id: 'editor.copy',
              quick: true,
              defaultKeybind: { key: 'c', primary: true },
              title: 'Copy',
              icon: 'i-lucide-copy',
              disabled: !hasSelection(),
              run: () => {
                void copyOrCut('copy')
              }
            },
            {
              id: 'editor.paste',
              quick: true,
              defaultKeybind: { key: 'v', primary: true },
              title: 'Paste',
              icon: 'i-lucide-clipboard-paste',
              disabled: view.state.readOnly,
              run: () => {
                void pasteClipboard()
              }
            },
            {
              id: 'editor.selectAll',
              defaultKeybind: { key: 'a', primary: true },
              title: 'Select All',
              icon: 'i-lucide-maximize-2',
              run: () => selectAll()
            },
            {
              id: 'editor.format',
              title: 'Format',
              icon: 'i-lucide-align-left',
              disabled: view.state.readOnly || !canFormatDocument(view),
              run: context => {
                const target = contextEditor(context)
                if (target) void formatDocument(target, 'auto')
              }
            }
          ]
        },
        {
          id: 'editor-lsp',
          actions: [
            {
              id: 'editor.goToDefinition',
              title: 'Go to Definition',
              icon: 'i-lucide-corner-down-right',
              disabled: !lspCapability('definitionProvider'),
              run: context => {
                const target = contextEditor(context)
                if (target) {
                  target.focus()
                  void jumpToDefinition(target)
                }
              }
            },
            {
              id: 'editor.findReferences',
              title: 'Find References',
              icon: 'i-lucide-search-check',
              disabled: !lspCapability('referencesProvider'),
              run: context => {
                const target = contextEditor(context)
                if (target) {
                  target.focus()
                  void findReferences(target)
                }
              }
            },
            {
              id: 'editor.renameSymbol',
              title: 'Rename Symbol',
              icon: 'i-lucide-pen-line',
              disabled:
                view.state.readOnly ||
                !lspCapability('renameProvider') ||
                !view.state.wordAt(view.state.selection.main.head),
              run: context => {
                const target = contextEditor(context)
                if (target) {
                  target.focus()
                  runSalpRename(target)
                }
              }
            },
            {
              id: 'editor.quickFix',
              title: 'Quick Fix…',
              icon: 'i-lucide-lightbulb',
              // Mod-. is CodeMirror's binding; the menu only shows it.
              defaultKeybind: { key: '.', primary: true },
              disabled: view.state.readOnly || !lspCapability('codeActionProvider'),
              run: context => {
                const target = contextEditor(context)
                if (target) {
                  target.focus()
                  runSalpCodeAction(target, { reportEmpty: true })
                }
              }
            }
          ]
        }
      ]
      for (const contribute of view.state.facet(editorMenuContributions)) {
        const group = contribute(view)
        if (group) groups.push(group)
      }
      return groups
    }
  }
}
