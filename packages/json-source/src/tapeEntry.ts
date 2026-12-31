/** The structure of JSONC files that somebody is editing, and edits that write as little as possible. */
export {
  ARRAY,
  LITERAL,
  NONE,
  OBJECT,
  STRING,
  Tape,
  type Damage,
  type Source,
  type Span,
  type Tags
} from './tape'
export { SharedTape, TapeReader, type TextEdit } from './sharedTape'
export { Snapshot, valueOf } from './snapshot'
export { commaAfter, Copy, Edits, type Lines } from './edits'
export { changesFor, TapeEditor, type JsonEdit } from './jsonEdit'
