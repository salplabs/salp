import { closeBrackets, closeBracketsKeymap } from '@codemirror/autocomplete'
import { defaultKeymap, historyKeymap, indentWithTab } from '@codemirror/commands'
import { bracketMatching, foldGutter, foldKeymap, indentOnInput } from '@codemirror/language'
import { lintKeymap } from '@codemirror/lint'
import { highlightSelectionMatches } from '@codemirror/search'
import { EditorState, Prec, type EditorSelection, type Extension } from '@codemirror/state'
import {
  drawSelection,
  dropCursor,
  highlightActiveLine,
  highlightActiveLineGutter,
  highlightSpecialChars,
  keymap,
  lineNumbers,
  rectangularSelection,
  crosshairCursor,
  EditorView,
  runScopeHandlers
} from '@codemirror/view'
import { editorHoverBridge, editorTooltipSpace } from './editorInput'
import { editorLspPanelsExtension } from './editorLspPanels'
import { editorPanelsExtension } from './editorPanels'
import { salpFormattingExtension } from '../lsp/lspFormatting'
import { editorKeymapExtension, withoutConfigurableCommands } from './editorKeymap'
import { salpIndentService } from './indent'
import { normalizedKeyboardEvent } from '../../utils/keyboard'

/** Open markers appear on gutter hover; folded ranges stay marked so collapsed code is never hidden silently. */
function foldMarker(open: boolean): HTMLElement {
  const marker = document.createElement('span')
  marker.className = open ? 'cm-fold-marker cm-fold-marker-open' : 'cm-fold-marker'
  marker.textContent = open ? '⌄' : '›'
  marker.title = open ? 'Fold' : 'Unfold'
  return marker
}

export function preservesSelectionOnSecondaryButton(
  button: number,
  ranges: readonly { empty: boolean }[]
): boolean {
  return button === 2 && ranges.some(range => !range.empty)
}

const secondaryButtonSelections = new WeakMap<EditorView, EditorSelection>()
const pendingKeyboardShortcuts = new WeakMap<EditorView, KeyboardEvent>()

function dispatchNormalizedKeyEvent(
  view: EditorView,
  normalized: KeyboardEvent,
  original: Pick<Event, 'preventDefault'>
): boolean {
  if (!runScopeHandlers(view, normalized, 'editor')) {
    return false
  }
  original.preventDefault()
  return true
}

function canDeferKeyboardInput(event: KeyboardEvent): boolean {
  return (
    event.key.length === 1 &&
    event.code.length > 0 &&
    !event.altKey &&
    !event.ctrlKey &&
    !event.metaKey &&
    !event.isComposing
  )
}

/** Retain a printable key until Safari reveals its composed input character. */
export function handleNormalizedKeydown(
  view: EditorView,
  event: KeyboardEvent,
  mac?: boolean
): boolean {
  pendingKeyboardShortcuts.delete(view)
  const normalized = normalizedKeyboardEvent(event, mac)
  if (normalized && dispatchNormalizedKeyEvent(view, normalized, event)) {
    return true
  }
  if (!normalized && canDeferKeyboardInput(event)) {
    pendingKeyboardShortcuts.set(view, event)
  }
  return false
}

function isComposedTextInput(event: InputEvent): boolean {
  return (
    (event.inputType === 'insertText' || event.inputType === 'insertCompositionText') &&
    !event.isComposing &&
    !!event.data
  )
}

/** Run a pending physical shortcut at the beforeinput insertion boundary. */
export function runNormalizedBeforeinput(
  view: EditorView,
  event: InputEvent,
  mac?: boolean
): boolean {
  const pending = pendingKeyboardShortcuts.get(view)
  pendingKeyboardShortcuts.delete(view)
  if (!pending || !isComposedTextInput(event)) {
    return false
  }
  const normalized = normalizedKeyboardEvent(pending, mac, event.data)
  return normalized ? dispatchNormalizedKeyEvent(view, normalized, event) : false
}

export function clearPendingNormalizedKeydown(view: EditorView): void {
  pendingKeyboardShortcuts.delete(view)
}

function restoreSecondaryButtonSelection(view: EditorView): void {
  const selection = secondaryButtonSelections.get(view)
  if (!selection) {
    return
  }
  // Always refresh the browser selection. Safari can change the native DOM
  // selection while leaving CodeMirror's internal selection untouched.
  view.focus()
  if (!view.state.selection.eq(selection, true)) {
    view.dispatch({ selection, userEvent: 'select.pointer' })
  }
}

/** Display and editing behaviors users can switch off in Settings; all default on. */
type SalpEditorSetupOptions = {
  lineNumbers?: boolean
  activeLine?: boolean
  folding?: boolean
  closeBrackets?: boolean
}

/**
 * Editor chrome and input using CodeMirror's multi-cursor defaults and
 * the Monaco chords in {@link editorKeymapExtension}.
 * The host owns history, the shared dirty checkpoint and project indentation.
 * The LSP compartment owns completion, so this setup adds no completion facet.
 */
export function salpEditorSetup(options: SalpEditorSetupOptions = {}): Extension {
  const {
    lineNumbers: numbers = true,
    activeLine = true,
    folding = true,
    closeBrackets: pairs = true
  } = options
  return [
    // Safari and other browsers may expose an Alt/Option shortcut as text.
    // Probe CodeMirror's regular keymaps with the physical key first, and
    // only consume the original event when one of those keymaps handles it.
    Prec.highest(
      EditorView.domEventHandlers({
        keydown(event, view) {
          return handleNormalizedKeydown(view, event)
        },
        beforeinput(event, view) {
          return runNormalizedBeforeinput(view, event)
        },
        keyup(_event, view) {
          clearPendingNormalizedKeydown(view)
          return false
        },
        compositionstart(_event, view) {
          clearPendingNormalizedKeydown(view)
          return false
        },
        compositionend(_event, view) {
          clearPendingNormalizedKeydown(view)
          return false
        },
        blur(_event, view) {
          clearPendingNormalizedKeydown(view)
          return false
        }
      })
    ),
    numbers ? lineNumbers() : [],
    activeLine ? highlightActiveLineGutter() : [],
    highlightSpecialChars(),
    folding ? foldGutter({ markerDOM: foldMarker }) : [],
    drawSelection(),
    dropCursor(),
    EditorState.allowMultipleSelections.of(true),
    EditorView.clickAddsSelectionRange.of(event => event.button === 0 && event.altKey),
    EditorState.tabSize.of(4),
    salpIndentService(),
    indentOnInput(),
    bracketMatching(),
    pairs ? closeBrackets() : [],
    activeLine ? highlightActiveLine() : [],
    highlightSelectionMatches(),
    editorPanelsExtension(),
    editorLspPanelsExtension(),
    rectangularSelection(),
    crosshairCursor(),
    editorTooltipSpace(),
    editorHoverBridge(),
    // A secondary-button click should open the native context menu without
    // changing an existing selection. This is what makes right-click paste
    // replace the selected range instead of the whole current line.
    Prec.high(
      EditorView.domEventHandlers({
        mousedown(event, view) {
          if (!preservesSelectionOnSecondaryButton(event.button, view.state.selection.ranges)) {
            secondaryButtonSelections.delete(view)
            // With nothing selected, the menu acts where the click lands, as a left click would.
            const pos =
              event.button === 2 ? view.posAtCoords({ x: event.clientX, y: event.clientY }) : null
            if (pos !== null && pos !== view.state.selection.main.head)
              view.dispatch({ selection: { anchor: pos } })
            return false
          }
          secondaryButtonSelections.set(view, view.state.selection)
          event.preventDefault()
          return true
        },
        // Some browsers update the editor's DOM/native selection between the
        // secondary mousedown and the context menu. Restore the CodeMirror
        // selection on mouseup as well as immediately before the menu opens.
        mouseup(event, view) {
          if (event.button !== 2) {
            return false
          }
          restoreSecondaryButtonSelection(view)
          return false
        },
        contextmenu(_event, view) {
          restoreSecondaryButtonSelection(view)
          return false
        },
        // Safari can move the native selection after `contextmenu` has fired,
        // and only commits that selection when the native menu's Paste item is
        // chosen. Restore once more at the insertion boundary so the paste is
        // applied to the original CodeMirror range.
        beforeinput(event, view) {
          if (!event.inputType.startsWith('insert')) {
            return false
          }
          restoreSecondaryButtonSelection(view)
          secondaryButtonSelections.delete(view)
          return false
        },
        paste(_event, view) {
          restoreSecondaryButtonSelection(view)
          secondaryButtonSelections.delete(view)
          return false
        }
      })
    ),
    editorKeymapExtension(),
    Prec.lowest(
      keymap.of([
        ...closeBracketsKeymap,
        ...withoutConfigurableCommands(defaultKeymap),
        ...historyKeymap,
        ...foldKeymap,
        ...lintKeymap
      ])
    ),
    // Keep the formatter shortcut on the editor itself. LSP client
    // extensions are attached asynchronously, so registering this only on
    // the client can let Shift+Alt+F fall through as text input.
    salpFormattingExtension(),
    keymap.of([indentWithTab])
  ]
}
