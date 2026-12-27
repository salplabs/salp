import { deleteBracketPair } from '@codemirror/autocomplete'
import {
  addCursorAbove,
  addCursorBelow,
  copyLineDown,
  copyLineUp,
  cursorCharLeft,
  cursorCharRight,
  cursorDocEnd,
  cursorDocStart,
  cursorGroupLeft,
  cursorGroupRight,
  cursorLineBoundaryBackward,
  cursorLineBoundaryForward,
  cursorLineDown,
  cursorLineEnd,
  cursorLineStart,
  cursorLineUp,
  cursorMatchingBracket,
  cursorPageDown,
  cursorPageUp,
  deleteCharBackward,
  deleteCharForward,
  deleteGroupBackward,
  deleteGroupForward,
  deleteLine,
  deleteToLineEnd,
  deleteToLineStart,
  indentLess,
  indentMore,
  lineComment,
  lineUncomment,
  moveLineDown,
  moveLineUp,
  redo,
  selectAll,
  selectCharLeft,
  selectCharRight,
  selectDocEnd,
  selectDocStart,
  selectGroupLeft,
  selectGroupRight,
  selectLine,
  selectLineBoundaryBackward,
  selectLineBoundaryForward,
  selectLineDown,
  selectLineEnd,
  selectLineStart,
  selectLineUp,
  selectPageDown,
  selectPageUp,
  splitLine,
  toggleBlockComment,
  toggleComment,
  transposeChars,
  undo,
  undoSelection
} from '@codemirror/commands'
import { foldAll, foldCode, unfoldAll, unfoldCode } from '@codemirror/language'
import { nextDiagnostic, previousDiagnostic } from '@codemirror/lint'
import {
  replaceAll,
  selectMatches,
  selectNextOccurrence,
  selectSelectionMatches
} from '@codemirror/search'
import { Compartment, EditorSelection, Prec, type Extension } from '@codemirror/state'
import { EditorView, keymap, ViewPlugin, type KeyBinding } from '@codemirror/view'
import { isMacPlatform } from '~/utils/keyboard'
import { eventMatchesKeybind, onKeybindChange } from '~/utils/actions'
import {
  activeEditorKeybinds,
  configurableEditorCommandMetadata,
  type ConfigurableEditorCommandMeta
} from './editorKeymapMetadata'
export { activeEditorKeybinds, type ConfigurableEditorCommandMeta }
import { salpInsertNewlineAndIndent, salpInsertPlainNewlineAndIndent } from './indent'
import {
  closeEditorSearch,
  closeEditorDialog,
  openEditorDiagnostics,
  openEditorGotoLine,
  navigateEditorSearch,
  openEditorSearch,
  runEditorSearchCommand
} from './editorPanels'

/**
 * Insert a cursor on every line covered by the current selection(s).
 * Monaco / VS Code: Shift+Alt+I
 */
function addCursorAtEachSelectionLine(view: EditorView): boolean {
  const ranges: ReturnType<typeof EditorSelection.cursor>[] = []
  for (const range of view.state.selection.ranges) {
    if (range.empty) {
      ranges.push(EditorSelection.cursor(range.head))
      continue
    }
    const startLine = view.state.doc.lineAt(range.from)
    const endLine = view.state.doc.lineAt(range.to)
    for (let number = startLine.number; number <= endLine.number; number++) {
      const line = view.state.doc.line(number)
      ranges.push(EditorSelection.cursor(line.to))
    }
  }
  if (ranges.length <= 1) {
    return false
  }
  view.dispatch({
    selection: EditorSelection.create(ranges),
    userEvent: 'select'
  })
  return true
}

/** Open the shared search panel with its replace field focused (VS Code Mod-H). */
function openReplacePanel(view: EditorView): boolean {
  return openEditorSearch(view, true)
}

/**
 * Monaco / VS Code-style editor keybindings for CodeMirror 6.
 * Prefer this over CodeMirror's default keymap when matching IDE muscle memory.
 */
export const editorKeymap: readonly KeyBinding[] = [
  // Search / replace / go to line
  // Ctrl+G opens Go to line on every platform, ahead of Mod+G search navigation.
  { key: 'Ctrl-g', run: openEditorGotoLine },
  { key: 'Mod-f', run: view => openEditorSearch(view), scope: 'editor search-panel' },
  {
    key: 'F3',
    run: view => navigateEditorSearch(view),
    shift: view => navigateEditorSearch(view, true),
    preventDefault: true,
    scope: 'editor search-panel'
  },
  {
    key: 'Mod-g',
    run: view => navigateEditorSearch(view),
    shift: view => navigateEditorSearch(view, true),
    preventDefault: true,
    scope: 'editor search-panel'
  },
  { key: 'Mod-h', run: openReplacePanel, scope: 'editor search-panel' },
  {
    key: 'Escape',
    run: view => closeEditorDialog(view) || closeEditorSearch(view),
    scope: 'editor search-panel'
  },
  {
    key: 'Alt-Enter',
    run: view => runEditorSearchCommand(view, selectMatches),
    scope: 'editor search-panel'
  },
  {
    key: 'Mod-Alt-Enter',
    run: view => runEditorSearchCommand(view, replaceAll),
    scope: 'editor search-panel'
  },
  { key: 'Mod-Alt-g', run: openEditorGotoLine },

  // Basic editing / movement — high precedence so Enter beats defaultKeymap
  // insertNewlineAndIndent (which would emit spaces into tab-indented buffers).
  {
    key: 'Enter',
    run: salpInsertNewlineAndIndent,
    shift: salpInsertPlainNewlineAndIndent
  },
  {
    key: 'ArrowLeft',
    run: cursorCharLeft,
    shift: selectCharLeft,
    preventDefault: true
  },
  {
    key: 'Mod-ArrowLeft',
    mac: 'Alt-ArrowLeft',
    run: cursorGroupLeft,
    shift: selectGroupLeft
  },
  {
    key: 'ArrowRight',
    run: cursorCharRight,
    shift: selectCharRight,
    preventDefault: true
  },
  {
    key: 'Mod-ArrowRight',
    mac: 'Alt-ArrowRight',
    run: cursorGroupRight,
    shift: selectGroupRight
  },
  {
    key: 'ArrowUp',
    run: cursorLineUp,
    shift: selectLineUp,
    preventDefault: true
  },
  {
    key: 'ArrowDown',
    run: cursorLineDown,
    shift: selectLineDown,
    preventDefault: true
  },
  {
    key: 'Home',
    run: cursorLineBoundaryBackward,
    shift: selectLineBoundaryBackward
  },
  {
    mac: 'Cmd-ArrowLeft',
    run: cursorLineBoundaryBackward,
    shift: selectLineBoundaryBackward
  },
  { key: 'Mod-Home', run: cursorDocStart, shift: selectDocStart },
  { mac: 'Cmd-ArrowUp', run: cursorDocStart, shift: selectDocStart },
  { key: 'PageUp', run: cursorPageUp, shift: selectPageUp },
  { mac: 'Ctrl-ArrowUp', run: cursorPageUp, shift: selectPageUp },
  { key: 'PageDown', run: cursorPageDown, shift: selectPageDown },
  { mac: 'Ctrl-ArrowDown', run: cursorPageDown, shift: selectPageDown },
  {
    key: 'End',
    run: cursorLineBoundaryForward,
    shift: selectLineBoundaryForward
  },
  {
    mac: 'Cmd-ArrowRight',
    run: cursorLineBoundaryForward,
    shift: selectLineBoundaryForward
  },
  { key: 'Mod-End', run: cursorDocEnd, shift: selectDocEnd },
  { mac: 'Cmd-ArrowDown', run: cursorDocEnd, shift: selectDocEnd },

  // Multi-cursor (Monaco / VS Code)
  {
    key: 'Ctrl-Alt-ArrowUp',
    mac: 'Cmd-Alt-ArrowUp',
    run: addCursorAbove,
    preventDefault: true
  },
  {
    key: 'Ctrl-Alt-ArrowDown',
    mac: 'Cmd-Alt-ArrowDown',
    run: addCursorBelow,
    preventDefault: true
  },

  // Selection / delete
  { key: 'Mod-a', run: selectAll },
  { key: 'Backspace', run: deleteBracketPair },
  { key: 'Backspace', run: deleteCharBackward, shift: deleteCharBackward },
  { key: 'Delete', run: deleteCharForward },
  { key: 'Mod-Backspace', mac: 'Alt-Backspace', run: deleteGroupBackward },
  { key: 'Mod-Delete', mac: 'Alt-Delete', run: deleteGroupForward },
  { mac: 'Mod-Backspace', run: deleteToLineStart },
  { mac: 'Mod-Delete', run: deleteToLineEnd },

  // macOS emacs-style chords Monaco also supports
  {
    mac: 'Ctrl-b',
    run: cursorCharLeft,
    shift: selectCharLeft,
    preventDefault: true
  },
  { mac: 'Ctrl-f', run: cursorCharRight, shift: selectCharRight },
  { mac: 'Ctrl-p', run: cursorLineUp, shift: selectLineUp },
  { mac: 'Ctrl-n', run: cursorLineDown, shift: selectLineDown },
  { mac: 'Ctrl-a', run: cursorLineStart, shift: selectLineStart },
  { mac: 'Ctrl-e', run: cursorLineEnd, shift: selectLineEnd },
  { mac: 'Ctrl-d', run: deleteCharForward },
  { mac: 'Ctrl-h', run: deleteCharBackward },
  { mac: 'Ctrl-k', run: deleteToLineEnd },
  { mac: 'Ctrl-o', run: splitLine },
  { mac: 'Ctrl-t', run: transposeChars },

  // Lines
  { key: 'Shift-Mod-\\', run: cursorMatchingBracket },

  // Indent / fold / comment
  { key: 'Tab', run: indentMore, shift: indentLess, preventDefault: true },
  { key: 'Ctrl-Shift-[', mac: 'Cmd-Alt-[', run: foldCode },
  { key: 'Ctrl-Shift-]', mac: 'Cmd-Alt-]', run: unfoldCode },

  // History
  { key: 'Mod-z', run: undo, preventDefault: true },
  { key: 'Mod-y', run: redo, preventDefault: true },
  { key: 'Mod-Shift-z', run: redo, preventDefault: true },
  { key: 'Mod-u', run: undoSelection, preventDefault: true },

  // Diagnostics
  { key: 'Mod-Shift-m', run: openEditorDiagnostics },
  { key: 'F8', run: nextDiagnostic },
  { key: 'Shift-F8', run: previousDiagnostic }
]

/** An editor command whose shortcut can be rebound in Settings. */
type ConfigurableEditorCommand = ConfigurableEditorCommandMeta & {
  run: (view: EditorView) => boolean
}

const configurableCommandRunners: Record<string, (view: EditorView) => boolean> = {
  'editor.toggleComment': toggleComment,
  'editor.toggleBlockComment': toggleBlockComment,
  'editor.deleteLine': deleteLine,
  'editor.moveLineUp': moveLineUp,
  'editor.moveLineDown': moveLineDown,
  'editor.copyLineUp': copyLineUp,
  'editor.copyLineDown': copyLineDown,
  'editor.selectLine': selectLine,
  'editor.selectNextOccurrence': selectNextOccurrence,
  'editor.selectAllOccurrences': selectSelectionMatches,
  'editor.cursorAtLineEnds': addCursorAtEachSelectionLine,
  'editor.indent': indentMore,
  'editor.outdent': indentLess,
  'editor.addLineComment': lineComment,
  'editor.removeLineComment': lineUncomment,
  'editor.foldAll': foldAll,
  'editor.unfoldAll': unfoldAll
}

export const configurableEditorCommands: readonly ConfigurableEditorCommand[] =
  configurableEditorCommandMetadata.map(meta => ({
    ...meta,
    run: configurableCommandRunners[meta.id]!
  }))

/** Drops CodeMirror's built-in chords for configurable commands, so rebinding or unbinding one retires its old key. */
export function withoutConfigurableCommands(bindings: readonly KeyBinding[]): KeyBinding[] {
  const runs = new Set<KeyBinding['run']>(configurableEditorCommands.map(command => command.run))
  return bindings.filter(binding => !runs.has(binding.run))
}

/**
 * Recorded shortcuts match through the same matcher that recorded them: CodeMirror key
 * names drop Shift for typed symbols, so `Mod-Shift-/` (Cmd+Shift+7 on German layouts)
 * would never fire as a named binding. They run on keydown ahead of every keymap so the
 * user's choice beats built-in chords; the `any` binding serves keys that editor setup
 * replays after normalizing a composed Option character.
 */
function configurableBindings(): Extension {
  const active = configurableEditorCommands.map(command => ({
    command,
    binds: activeEditorKeybinds(command)
  }))
  const run = (view: EditorView, event: KeyboardEvent) => {
    if (event.isComposing) return false
    const mac = isMacPlatform()
    for (const { command, binds } of active) {
      const bind = binds.find(candidate => eventMatchesKeybind(event, candidate, mac))
      // The second stroke of a chord is never text, even when the command has nothing to do.
      if (bind) return command.run(view) || !!command.preventDefault || !!bind.second
    }
    return false
  }
  return [
    Prec.highest(
      EditorView.domEventHandlers({
        keydown(event, view) {
          if (!run(view, event)) return false
          event.preventDefault()
          return true
        }
      })
    ),
    keymap.of([{ any: run }])
  ]
}

/** Monaco-aligned keymap as a CodeMirror extension; rebinding in Settings applies to open editors. */
export function editorKeymapExtension(): Extension {
  const configurable = new Compartment()
  return [
    Prec.high(keymap.of([...editorKeymap])),
    Prec.high(configurable.of(configurableBindings())),
    ViewPlugin.define(view => {
      const stop = onKeybindChange(() => {
        view.dispatch({ effects: configurable.reconfigure(configurableBindings()) })
      })
      return { destroy: stop }
    })
  ]
}
