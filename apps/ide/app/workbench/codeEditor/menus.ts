import { editorCommands } from '@salplabs/pegea/commands'
import { mainRange, runCommand, wordAt, isCaret } from '@salplabs/pegea'
import {
  copyToClipboard,
  cutToClipboard,
  hasSelection,
  pasteFromClipboard
} from '@salplabs/pegea/features'
import type { CodeEditor } from './documentEditor'
import type { EditorMenuGroup } from './types'

/** What the context menu of an editor offers at the moment. */
export function editorMenu(editor: CodeEditor): EditorMenuGroup[] {
  const { view, model, commands, isReadOnly } = editor
  const canCopy = hasSelection(view)
  const head = mainRange(model.selection).head
  const line = model.text.lineAt(head)
  const folded = view.layout.hiddenBelow(line)
  const lens = editor.lens?.title
  /** Most commands continue in the text, or in a dialog that returns to it. */
  const focused = (run: () => unknown) => () => {
    view.focus()
    void run()
  }
  const groups: EditorMenuGroup[] = [
    {
      id: 'editor-history',
      actions: [
        {
          id: 'editor.undo',
          quick: true,
          defaultKeybind: { key: 'z', primary: true },
          title: 'Undo',
          icon: 'i-lucide-undo-2',
          disabled: !editor.canUndo,
          run: () => editor.undo()
        },
        {
          id: 'editor.redo',
          quick: true,
          defaultKeybind: { key: 'z', primary: true, shift: true },
          title: 'Redo',
          icon: 'i-lucide-redo-2',
          disabled: !editor.canRedo,
          run: () => editor.redo()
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
          disabled: !canCopy || isReadOnly,
          run: () => void cutToClipboard(view)
        },
        {
          id: 'editor.copy',
          quick: true,
          defaultKeybind: { key: 'c', primary: true },
          title: 'Copy',
          icon: 'i-lucide-copy',
          disabled: !canCopy,
          run: () => void copyToClipboard(view)
        },
        {
          id: 'editor.paste',
          quick: true,
          defaultKeybind: { key: 'v', primary: true },
          title: 'Paste',
          icon: 'i-lucide-clipboard-paste',
          disabled: isReadOnly,
          run: () => void pasteFromClipboard(view)
        }
      ]
    },
    {
      id: 'editor-search',
      actions: [
        {
          id: 'editor.find',
          title: 'Find and replace',
          icon: 'i-lucide-search',
          run: () => editor.panels.openSearch()
        },
        {
          id: 'editor.format',
          title: 'Format',
          icon: 'i-lucide-align-left',
          disabled: !commands.canFormat,
          run: () => void editor.format()
        },
        {
          id: 'editor.toggleFold',
          title: folded ? 'Unfold' : 'Fold',
          icon: 'i-lucide-fold-vertical',
          disabled: view.options.folding === false || (!folded && !view.foldableBelow(line)),
          run: focused(() => view.toggleFold(line))
        }
      ]
    },
    {
      id: 'editor-selection',
      submenu: { title: 'Selection', icon: 'i-lucide-text-select' },
      actions: [
        {
          id: 'editor.selectAll',
          defaultKeybind: { key: 'a', primary: true },
          title: 'Select All',
          icon: 'i-lucide-maximize-2',
          run: focused(() => runCommand(view, editorCommands.selectAll))
        },
        {
          id: 'editor.expandSelection',
          title: 'Expand Selection',
          icon: 'i-lucide-expand',
          disabled: !editor.client?.connection.capabilities?.selectionRangeProvider,
          defaultKeybind: { key: 'ArrowRight', alt: true, shift: true },
          run: focused(() => void editor.features?.local?.select(true))
        },
        {
          id: 'editor.shrinkSelection',
          title: 'Shrink Selection',
          icon: 'i-lucide-shrink',
          disabled: !editor.client?.connection.capabilities?.selectionRangeProvider,
          defaultKeybind: { key: 'ArrowLeft', alt: true, shift: true },
          run: focused(() => void editor.features?.local?.select(false))
        },
        {
          id: 'editor.selectNextOccurrence',
          title: 'Select next occurrence',
          icon: 'i-lucide-text-select',
          run: focused(() => runCommand(view, editorCommands.selectNextOccurrence))
        },
        {
          id: 'editor.skipOccurrence',
          title: 'Skip occurrence',
          icon: 'i-lucide-skip-forward',
          run: focused(() => runCommand(view, editorCommands.skipOccurrence))
        }
      ]
    },
    {
      id: 'editor-lines',
      submenu: { title: 'Edit text', icon: 'i-lucide-text-cursor-input' },
      actions: [
        {
          id: 'editor.insertLineAbove',
          title: 'Insert line above',
          icon: 'i-lucide-arrow-up-to-line',
          disabled: isReadOnly,
          run: focused(() => runCommand(view, editorCommands.insertLineAbove))
        },
        {
          id: 'editor.insertLineBelow',
          title: 'Insert line below',
          icon: 'i-lucide-arrow-down-to-line',
          disabled: isReadOnly,
          run: focused(() => runCommand(view, editorCommands.insertLineBelow))
        },
        {
          id: 'editor.joinLines',
          icon: 'i-lucide-wrap-text',
          title: 'Join Lines',
          disabled: isReadOnly,
          run: focused(() => runCommand(view, editorCommands.joinLines))
        },
        {
          id: 'editor.sortLines',
          icon: 'i-lucide-arrow-down-a-z',
          title: 'Sort Lines Ascending',
          disabled: isReadOnly,
          run: focused(() => runCommand(view, editorCommands.sortLines))
        },
        {
          id: 'editor.reverseSort',
          icon: 'i-lucide-arrow-up-a-z',
          title: 'Sort Lines Descending',
          disabled: isReadOnly,
          run: focused(() => runCommand(view, editorCommands.reverseSort))
        },
        {
          id: 'editor.trimTrailing',
          icon: 'i-lucide-remove-formatting',
          title: 'Trim Trailing Whitespace',
          disabled: isReadOnly,
          run: focused(() => runCommand(view, editorCommands.trimTrailing))
        },
        {
          id: 'editor.uppercase',
          icon: 'i-lucide-case-upper',
          title: 'Convert to Uppercase',
          disabled: isReadOnly,
          run: focused(() => runCommand(view, editorCommands.uppercase))
        },
        {
          id: 'editor.lowercase',
          icon: 'i-lucide-case-lower',
          title: 'Convert to Lowercase',
          disabled: isReadOnly,
          run: focused(() => runCommand(view, editorCommands.lowercase))
        }
      ]
    },
    {
      id: 'editor-lsp',
      actions: [
        {
          id: 'editor.goToDefinition',
          title: 'Peek Definition',
          icon: 'i-lucide-corner-down-right',
          disabled: !commands.canFindDefinition,
          run: focused(() => commands.goToDefinition())
        },
        ...(lens
          ? [
              {
                id: 'editor.showCodeLens',
                title: lens,
                icon: 'i-lucide-scan',
                run: focused(() => editor.lens?.show())
              }
            ]
          : []),
        {
          id: 'editor.findReferences',
          title: 'Find References',
          icon: 'i-lucide-search-check',
          disabled: !commands.canFindReferences,
          run: focused(() => commands.findReferences())
        },
        {
          id: 'editor.renameSymbol',
          title: 'Rename Symbol',
          icon: 'i-lucide-pen-line',
          disabled: !commands.canRename || isCaret(wordAt(model.text, head)),
          run: focused(() => commands.rename())
        },
        {
          id: 'editor.quickFix',
          title: 'Quick Fix…',
          icon: 'i-lucide-lightbulb',
          defaultKeybind: { key: '.', primary: true },
          disabled: !commands.canFix,
          run: focused(() => commands.showActions(true))
        }
      ]
    }
  ]
  for (const contribute of editor.menus) {
    const group = contribute()
    if (group) groups.push(group)
  }
  return groups
}
