import { deleteTo, moveSelection } from './model/commands'
import { box, changeCase, transform, wordPart } from './model/transform'
import {
  caretsAtLineEnds,
  commentBlocks,
  commentLines,
  copyLines,
  deleteLines,
  moveLines,
  insertLine,
  selectLines
} from './model/lineCommands'
import { selectAllOccurrences, selectNextOccurrence } from './model/occurrences'
import { editing, editorCommands as basic, type Command } from './view/keymap'

const part =
  (direction: -1 | 1, select = false): Command =>
  ({ model }, extend) =>
    moveSelection(model, select || extend, ({ head }) => wordPart(model.text, head, direction))
const removePart = (direction: -1 | 1) =>
  editing(({ model }) => deleteTo(model, pos => wordPart(model.text, pos, direction)))
/** Applications bind these synchronously. A bare editing field only needs the basic keys. */
export const editorCommands = {
  ...basic,
  wordPartLeft: part(-1),
  wordPartRight: part(1),
  selectPartLeft: part(-1, true),
  selectPartRight: part(1, true),
  deletePartLeft: removePart(-1),
  deletePartRight: removePart(1),
  boxUp: view => box(view, 0, -1),
  boxDown: view => box(view, 0, 1),
  boxLeft: view => box(view, -1, 0),
  boxRight: view => box(view, 1, 0),
  joinLines: editing(({ model }) => transform(model, 'join')),
  sortLines: editing(({ model }) => transform(model, 'sort')),
  reverseSort: editing(({ model }) => transform(model, 'reverse')),
  trimTrailing: editing(({ model }) => transform(model, 'trim')),
  uppercase: editing(({ model }) => changeCase(model, true)),
  lowercase: editing(({ model }) => changeCase(model, false)),
  insertLineAbove: editing(view => insertLine(view.model, view.indentation, true)),
  insertLineBelow: editing(view => insertLine(view.model, view.indentation, false)),
  skipOccurrence: ({ model }) => selectNextOccurrence(model, true),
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
  cursorAtLineEnds: ({ model }) => caretsAtLineEnds(model)
} satisfies Record<string, Command>
