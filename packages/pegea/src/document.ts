/** Documents without anything that shows them, for code that also runs where there is no page. */
export { Text } from './text/text'
export { forEachPiece } from './text/pieces'
export { plainText, type Language } from './language/language'
export {
  addInverse,
  applyChanges,
  changesTo,
  invertChanges,
  mapPosition,
  type Change,
  type ChangeRange,
  type Changes
} from './model/changes'
export { EditorDocument, type DocumentEdit, type History, type Update } from './model/document'
export {
  createSelection,
  isCaret,
  mainRange,
  rangeFrom,
  rangeTo,
  singleSelection,
  type Selection,
  type SelectionRange
} from './model/selection'
export type { LineEnding } from './files/files'
export { MarkBuffer, MarkSet } from './marks/markSet'
