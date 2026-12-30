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
  type Tags
} from './tape'
export { SharedTape, TapeReader, type TextEdit } from './sharedTape'
export { Snapshot, strictValueOf, valueOf } from './snapshot'
export { commaAfter, Copy, Edits } from './edits'
export { changesFor, type JsonEdit } from './jsonEdit'
