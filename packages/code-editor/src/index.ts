export { Text, type Line } from './text/text'
export type { Language } from './language/language'
export { TOKEN_ROLES, TokenRuns, type TokenRole } from './language/tokens'
export { plainText } from './language/language'
export { json } from './language/json'
export {
  addInverse,
  applyChanges,
  changesTo,
  invertChanges,
  mapPosition,
  type Change,
  type Changes
} from './model/changes'
export {
  EditorDocument,
  UndoHistory,
  type DocumentEdit,
  type History,
  type Update
} from './model/document'
export { EditorModel, type Edit } from './model/editorModel'
export {
  createSelection,
  isCaret,
  mainRange,
  rangeFrom,
  rangeTo,
  sameSelection,
  singleSelection,
  type Selection,
  type SelectionRange
} from './model/selection'
export { insertText, replaceSelections, typeText, wordAt } from './model/commands'
export { MarkBuffer, MarkSet } from './marks/markSet'
export { EditorView, type EditorViewOptions, type GutterPart } from './view/editorView'
export type { BlockContent, BlockHandle } from './view/blocks'
export { LabelSet, type Label } from './view/labels'
export {
  defineColor,
  defineMark,
  markData,
  markValue,
  OUTLINE,
  paintOf,
  SOLID,
  WAVE,
  type MarkStyle
} from './view/palette'
export { installStyle } from './view/style'
export type { Surface, SurfaceMetrics } from './view/surface'
export { defaultPaintMode, supportsHighlights, type PaintMode } from './view/painter'
export { appendText, loadFile, toBlob, type LineEnding } from './files/files'
export { editing, editorCommands, runCommand, type Command } from './view/keymap'
export { insertNewline, type Indentation } from './model/newline'
