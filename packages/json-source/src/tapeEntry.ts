/** The structure of JSONC files that somebody is editing, and edits that write as little as possible. */
export {
  ARRAY,
  LITERAL,
  NONE,
  OBJECT,
  STRING,
  Tape,
  type Damage,
  type Names,
  type Source
} from './tape'
export { commaAfter, Copy, Edits } from './edits'
export { changesFor, type JsonEdit } from './jsonEdit'
