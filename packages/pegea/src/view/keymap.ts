import {
  deleteBackward,
  deleteTo,
  indentSelection,
  lineEndFrom,
  lineStartFrom,
  moveByCharacter,
  moveByWord,
  moveSelection,
  selectAll,
  simplifySelection
} from '../model/commands'
import {
  bracketPair,
  caretsAtLineEnds,
  commentBlocks,
  commentLines,
  copyLines,
  deleteLines,
  moveLines,
  selectLines,
  splitLine,
  transposeCharacters
} from '../model/lineCommands'
import { insertNewline } from '../model/newline'
import { selectAllOccurrences, selectNextOccurrence } from '../model/occurrences'
import {
  createSelection,
  isCaret,
  mainRange,
  rangeFrom,
  rangeTo,
  singleSelection
} from '../model/selection'
import type { EditorView } from './editorView'
import { moveByRows } from './movement'

/**
 * Does something in an editor. `extends` is whether Shift is held, which extends the selection for
 * commands that move. Returning false means that there was nothing to do.
 */
export type Command = (view: EditorView, extend: boolean) => boolean | void

const edits = new WeakSet<Command>()
/** Marks a command as one that a read-only editor does not run. */
export function editing(command: Command): Command {
  edits.add(command)
  return command
}

/** Runs a command and shows the caret afterwards. Returns whether it did something. */
export function runCommand(view: EditorView, command: Command, extend = false): boolean {
  if (view.options.readOnly && edits.has(command)) return false
  if (command(view, extend) === false) return false
  view.reveal()
  return true
}

export const isMac = /Mac|iP(hone|ad|od)/.test(navigator.platform)

const byCharacter =
  (direction: -1 | 1): Command =>
  ({ model }, extend) =>
    moveSelection(model, extend, range =>
      extend || isCaret(range)
        ? moveByCharacter(model.text, range.head, direction)
        : direction < 0
          ? rangeFrom(range)
          : rangeTo(range)
    )
const byWord =
  (direction: -1 | 1): Command =>
  ({ model }, extend) =>
    moveSelection(model, extend, ({ head }) => moveByWord(model.text, head, direction))
const toLineStart: Command = ({ model }, extend) =>
  moveSelection(model, extend, ({ head }) => lineStartFrom(model.text, head))
const toLineEnd: Command = ({ model }, extend) =>
  moveSelection(model, extend, ({ head }) => lineEndFrom(model.text, head))
const toStart: Command = ({ model }, extend) => moveSelection(model, extend, () => 0)
const toEnd: Command = ({ model }, extend) => moveSelection(model, extend, () => model.text.length)

/** Moves up or down. The column that the carets aim for lasts until something else moves them. */
const vertically =
  (rows: (view: EditorView) => number): Command =>
  (view, extend) => {
    const goals = moveByRows(view, rows(view), extend, view.columnGoals)
    view.columnGoals = goals
  }
const up = vertically(() => -1)
const down = vertically(() => 1)
const pageUp = vertically(view => -view.pageLines)
const pageDown = vertically(view => view.pageLines)

const deleting = (move: (view: EditorView, position: number) => number): Command =>
  editing(view => deleteTo(view.model, position => move(view, position)))
const deleteBack = editing(({ model, options }) =>
  deleteBackward(model, options.closeBrackets !== false)
)
const deleteForward = deleting(({ model }, at) => moveByCharacter(model.text, at, 1))
const deleteWordBack = deleting(({ model }, at) => moveByWord(model.text, at, -1))
const deleteWordForward = deleting(({ model }, at) => moveByWord(model.text, at, 1))
const deleteToLineStart = deleting(({ model: { text } }, at) => {
  const start = text.lineStart(text.lineAt(at))
  return at === start ? Math.max(0, at - 1) : start
})
const deleteToLineEnd = deleting(({ model: { text } }, at) => {
  const end = lineEndFrom(text, at)
  return at === end ? Math.min(text.length, at + 1) : end
})

/** Adds a caret in the row above the first one, or below the last one. */
const addCaret =
  (direction: -1 | 1): Command =>
  view => {
    const { model } = view
    const { ranges } = model.selection
    const edge = ranges.at(direction < 0 ? 0 : -1)!
    model.select({ ranges: [edge], main: 0 })
    moveByRows(view, direction, false)
    const added = mainRange(model.selection)
    const isNew = model.text.lineAt(added.head) !== model.text.lineAt(edge.head)
    model.select(createSelection(isNew ? [...ranges, added] : ranges, isNew ? ranges.length : 0))
    return isNew
  }

const toMatchingBracket: Command = ({ model }, extend) => {
  const { text } = model
  const { anchor, head } = mainRange(model.selection)
  const pair = model.language.findBrackets && bracketPair(text, head)
  if (!pair || pair.to < 0) return false
  // The caret stays on the same side of the bracket.
  const target = pair.from < head ? pair.to + 1 : pair.to
  model.select(singleSelection(extend ? anchor : target, target))
}

const setFold =
  (isFolded: boolean): Command =>
  view => {
    const { text, selection } = view.model
    let line = text.lineAt(mainRange(selection).head)
    if (!isFolded) return view.layout.hiddenBelow(line) > 0 && view.toggleFold(line)
    // Inside of something that can fold, its first line is the one to fold.
    for (; line >= 0; line = view.lineAround(line))
      if (!view.layout.hiddenBelow(line) && view.toggleFold(line)) return true
    return false
  }

const newline = editing((view, extend) => insertNewline(view.model, view.indentation, !extend))
const indent = (isOutdent: boolean | undefined, always: boolean) =>
  editing((view, extend) =>
    indentSelection(view.model, view.indentation.unit, isOutdent ?? extend, always)
  )

/** Commands that an application can offer in menus and give other keys. */
export const editorCommands = {
  toggleComment: editing(({ model }) => commentLines(model, 'toggle')),
  toggleBlockComment: editing(({ model }) => commentBlocks(model)),
  addLineComment: editing(({ model }) => commentLines(model, 'add')),
  removeLineComment: editing(({ model }) => commentLines(model, 'remove')),
  deleteLine: editing(({ model }) => deleteLines(model)),
  moveLineUp: editing(({ model }) => moveLines(model, -1)),
  moveLineDown: editing(({ model }) => moveLines(model, 1)),
  copyLineUp: editing(({ model }) => copyLines(model, -1)),
  copyLineDown: editing(({ model }) => copyLines(model, 1)),
  selectLine: ({ model }) => selectLines(model),
  selectNextOccurrence: ({ model }) => selectNextOccurrence(model),
  selectAllOccurrences: ({ model }) => selectAllOccurrences(model),
  cursorAtLineEnds: ({ model }) => caretsAtLineEnds(model),
  indent: indent(false, true),
  outdent: indent(true, true),
  fold: setFold(true),
  unfold: setFold(false),
  foldAll: view => view.foldAll(),
  unfoldAll: view => view.unfoldAll(),
  selectAll: ({ model }) => selectAll(model),
  undo: editing(({ model }) => model.undo()),
  redo: editing(({ model }) => model.redo())
} satisfies Record<string, Command>

/**
 * Keys by their names, like `Mod-Shift-z`. The parts are always in the order Mod, Ctrl, Alt, Shift.
 * `Mod` is Command on a Mac and Control elsewhere. A key without an entry for Shift passes it to
 * its command.
 */
const KEYS: Record<string, Command> = {
  ArrowLeft: byCharacter(-1),
  ArrowRight: byCharacter(1),
  ArrowUp: up,
  ArrowDown: down,
  PageUp: pageUp,
  PageDown: pageDown,
  Home: toLineStart,
  End: toLineEnd,
  'Mod-Home': toStart,
  'Mod-End': toEnd,
  Backspace: deleteBack,
  Delete: deleteForward,
  Enter: newline,
  Tab: indent(undefined, false),
  Escape: ({ model }) => simplifySelection(model),
  'Mod-a': editorCommands.selectAll,
  'Mod-z': editorCommands.undo,
  'Mod-Shift-z': editorCommands.redo,
  'Mod-u': ({ model }) => model.undoSelection(),
  'Mod-Shift-\\': toMatchingBracket,
  ...(isMac
    ? {
        'Alt-ArrowLeft': byWord(-1),
        'Alt-ArrowRight': byWord(1),
        'Mod-ArrowLeft': toLineStart,
        'Mod-ArrowRight': toLineEnd,
        'Mod-ArrowUp': toStart,
        'Mod-ArrowDown': toEnd,
        'Ctrl-ArrowUp': pageUp,
        'Ctrl-ArrowDown': pageDown,
        'Mod-Alt-ArrowUp': addCaret(-1),
        'Mod-Alt-ArrowDown': addCaret(1),
        'Alt-Backspace': deleteWordBack,
        'Alt-Delete': deleteWordForward,
        'Mod-Backspace': deleteToLineStart,
        'Mod-Delete': deleteToLineEnd,
        'Mod-Alt-[': editorCommands.fold,
        'Mod-Alt-]': editorCommands.unfold,
        'Ctrl-b': byCharacter(-1),
        'Ctrl-f': byCharacter(1),
        'Ctrl-p': up,
        'Ctrl-n': down,
        'Ctrl-a': toLineStart,
        'Ctrl-e': toLineEnd,
        'Ctrl-v': pageDown,
        'Ctrl-d': deleteForward,
        'Ctrl-h': deleteBack,
        'Ctrl-k': deleteToLineEnd,
        'Ctrl-o': editing(({ model }) => splitLine(model)),
        'Ctrl-t': editing(({ model }) => transposeCharacters(model))
      }
    : {
        'Mod-ArrowLeft': byWord(-1),
        'Mod-ArrowRight': byWord(1),
        'Mod-Alt-ArrowUp': addCaret(-1),
        'Mod-Alt-ArrowDown': addCaret(1),
        'Mod-Backspace': deleteWordBack,
        'Mod-Delete': deleteWordForward,
        'Mod-Shift-[': editorCommands.fold,
        'Mod-Shift-]': editorCommands.unfold,
        'Mod-y': editorCommands.redo
      })
}

/** The character of a key, also where Shift, Alt or a keyboard layout makes it another one. */
const CODES: Record<string, string> = { BracketLeft: '[', BracketRight: ']', Backslash: '\\' }

/** Runs the command for a pressed key. Returns whether the key is done. */
export function runKey(view: EditorView, event: KeyboardEvent): boolean {
  const { key, code, metaKey, ctrlKey, altKey, shiftKey } = event
  const isMod = isMac ? metaKey : ctrlKey
  let modifiers = isMod ? 'Mod-' : ''
  if (isMac && ctrlKey) modifiers += 'Ctrl-'
  if (altKey) modifiers += 'Alt-'
  const isCharacter = key.length === 1
  // Typed text is not for commands. AltGr reports itself as Control and Alt.
  if (isCharacter && !isMod && !ctrlKey) return false
  if (isCharacter && !isMac && altKey && key !== code.slice(3).toLowerCase() && !CODES[code])
    return false
  const name = isCharacter ? (CODES[code] ?? key.toLowerCase()) : key
  const exact = shiftKey ? KEYS[`${modifiers}Shift-${name}`] : undefined
  const command = exact ?? KEYS[modifiers + name]
  if (!command) return false
  if (command !== up && command !== down && command !== pageUp && command !== pageDown)
    view.columnGoals = undefined
  // Commands for letters do not have a variant that extends the selection, except on a Mac.
  if (!exact && shiftKey && isCharacter && !(isMac && ctrlKey)) return false
  const isDone = runCommand(view, command, shiftKey && !exact)
  // Escape is for others if there is nothing to do, and Tab moves on from what cannot be edited.
  return isDone || (key !== 'Escape' && key !== 'Tab')
}
