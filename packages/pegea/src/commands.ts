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

/** Applications bind these synchronously. A bare editing field only needs the basic keys. */
export const editorCommands = {
  ...basic,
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
