import type {
  TransformerEdit,
  TransformerIssue,
  TransformerStatementDraft
} from '@salplabs/editor-json-form'
import type { TransformerStatementInfo } from '@salplabs/ide-runtime/protocol'
import { NONE, OBJECT, type Tape } from '@salplabs/json-source/tape'
import { createFileSearch, type FileSearch } from '~/components/fileSearch'

type Statements = readonly TransformerStatementInfo[]

/** The statements that have controls of their own. All others come from extensions. */
const BUILTIN = ['import', 'extend', 'omit', 'debug']
export const isBuiltin = (name: string) => BUILTIN.includes(name)

/** Another file that a build merges with this one. */
export interface CombinedFile {
  /** The statement that names it, and which of the statement's files it is. */
  readonly statement: number
  readonly argument: number
  /** As it is in the comment. Empty if the statement names no file. */
  readonly path: string
  /** Whose value counts where both files have one. */
  readonly winner: 'this' | 'other'
  readonly replacesLists: boolean
  /** The other file itself doesn't get into the build. */
  readonly isLeftOut: boolean
}

export type CombinedFileChange = Partial<
  Pick<CombinedFile, 'path' | 'winner' | 'replacesLists' | 'isLeftOut'>
>

const draftOf = ({
  name,
  arguments: files,
  options
}: TransformerStatementInfo): TransformerStatementDraft => ({
  name,
  arguments: [...files],
  options: { ...options }
})

/** Reads the option as a build does, which also knows its older name and value. */
const replacesLists = ({ array, replace_arrays: older }: Record<string, string>) =>
  ['replace', 'true'].includes(array ?? older ?? '')

/**
 * One item for each file, in the order in which the build merges them. The files of one `@extend`
 * go below this one from the last to the first, so `@extend(a, b)` is `@extend(b) @extend(a)`.
 */
export function combinedFiles(statements: Statements): CombinedFile[] {
  return statements.flatMap(({ name, arguments: paths, options }, statement) => {
    if (name !== 'import' && name !== 'extend') return []
    const files = (paths.length ? paths : ['']).map((path, argument): CombinedFile => ({
      statement,
      argument,
      path,
      winner: name === 'extend' ? 'this' : 'other',
      replacesLists: replacesLists(options),
      isLeftOut: options.omit === 'true'
    }))
    return name === 'extend' ? files.reverse() : files
  })
}

const withOption = (options: Record<string, string>, name: string, value: string | null) => {
  const { [name]: _, ...others } = options
  return value === null ? others : { ...options, [name]: value }
}

/** Changes one file and leaves the others of its statement as they are. */
export function changeCombinedFile(
  statements: Statements,
  { statement: index, argument }: CombinedFile,
  change: CombinedFileChange
): TransformerEdit {
  const statement = draftOf(statements[index]!)
  const { path, winner, isLeftOut } = change
  const files = [...statement.arguments]
  if (path !== undefined) files[argument] = path
  let { name, options } = statement
  if (winner) name = winner === 'this' ? 'extend' : 'import'
  if (change.replacesLists !== undefined) {
    options = withOption(options, 'array', change.replacesLists ? 'replace' : null)
    options = withOption(options, 'replace_arrays', null)
  }
  if (isLeftOut !== undefined) options = withOption(options, 'omit', isLeftOut ? 'true' : null)

  const isWhole = files.length <= 1 || (path !== undefined && Object.keys(change).length === 1)
  if (isWhole) return { kind: 'set', index, statements: [{ name, arguments: files, options }] }
  const parts = [
    { ...statement, arguments: files.slice(0, argument) },
    { name, arguments: [files[argument]!], options },
    { ...statement, arguments: files.slice(argument + 1) }
  ]
  if (statement.name === 'extend') parts.reverse()
  return { kind: 'set', index, statements: parts.filter(part => part.arguments.length) }
}

export function removeCombinedFile(
  statements: Statements,
  { statement: index, argument }: CombinedFile
): TransformerEdit {
  const statement = draftOf(statements[index]!)
  const files = statement.arguments.filter((_, at) => at !== argument)
  if (!files.length) return { kind: 'remove', index }
  return { kind: 'set', index, statements: [{ ...statement, arguments: files }] }
}

/** A new file is most often a template, whose values this one may change. */
export const addCombinedFile = (path: string): TransformerEdit => ({
  kind: 'add',
  statement: { name: 'extend', arguments: [path], options: {} }
})

/** The events with debug messages. None means all of them. */
export function debugEvents({ arguments: names, options }: TransformerStatementInfo): string[] {
  const { id } = options
  return id && !names.includes(id) ? [...names, id] : names
}

export function changeDebugEvents(
  statements: Statements,
  index: number,
  events: readonly string[]
): TransformerEdit {
  const { name, options } = draftOf(statements[index]!)
  // The option names one more event, so it goes when that event does.
  const { id } = options
  const keepsId = !!id && events.includes(id)
  const names = keepsId ? events.filter(event => event !== id) : [...events]
  return {
    kind: 'set',
    index,
    statements: [
      { name, arguments: names, options: keepsId ? options : withOption(options, 'id', null) }
    ]
  }
}

/** The names of the events in an entity, an item or a block, or null for any other file. */
export function eventNames(tape: Tape): string[] | null {
  if (!tape.count || tape.kind(0) !== OBJECT) return null
  const owner = ['minecraft:entity', 'minecraft:item', 'minecraft:block']
    .map(name => tape.named(0, name))
    .find(entry => entry !== NONE)
  if (owner === undefined) return null
  const events = tape.named(owner, 'events')
  if (events === NONE) return []
  const names: string[] = []
  const end = tape.after(events)
  for (let at = events + 1; at < end; at = tape.after(at)) names.push(tape.keyText(at))
  return names
}

/** Problems of a statement, and only those of one file if a file is given. */
export function statementIssues(
  issues: readonly TransformerIssue[],
  statement: TransformerStatementInfo,
  text: string,
  argument?: number
): TransformerIssue[] {
  const { name, argumentLiterals } = statement
  return issues.filter(({ transformer, about }) => {
    // What a problem is about tells where it belongs also while edits move the places.
    if ((transformer !== null && transformer !== name) || !text.includes(about)) return false
    if (argument === undefined) return true
    const isAboutFile = argumentLiterals.includes(about)
    return isAboutFile ? argumentLiterals[argument] === about : argument === 0
  })
}

/** What a problem means for somebody who doesn't know how the comment is written. */
export function inWords(issue: TransformerIssue): TransformerIssue {
  if (issue.rule === 'std/transformer/missing-file')
    return { ...issue, message: "This file doesn't exist." }
  if (issue.rule === 'std/transformer/missing-argument' && issue.transformer !== null)
    return isBuiltin(issue.transformer) ? { ...issue, message: 'Choose a file.' } : issue
  if (issue.rule === 'std/transformer/unknown')
    return { ...issue, message: 'No installed extension knows this.' }
  return issue
}

// Paths

const folderOf = (path: string) => path.slice(0, Math.max(0, path.lastIndexOf('/')))
export const nameOf = (path: string) => path.slice(path.lastIndexOf('/') + 1)

/** Where a path in the comment of a file leads, or null if that is outside of the project. */
export function resolvePath(filePath: string, path: string): string | null {
  if (!/^\.\.?\//.test(path)) return /^([a-z]:|\/|$)/i.test(path) ? null : path
  const parts = folderOf(filePath).split('/').filter(Boolean)
  for (const part of path.split('/')) {
    if (part === '.' || !part) continue
    if (part !== '..') parts.push(part)
    else if (parts.pop() === undefined) return null
  }
  return parts.join('/')
}

/** How a file names another one: from its own folder, or from the project for another pack. */
export function pathFrom(filePath: string, target: string): string {
  const from = folderOf(filePath).split('/').filter(Boolean)
  const to = target.split('/')
  let shared = 0
  while (shared < from.length && shared < to.length - 1 && from[shared] === to[shared]) shared++
  if (from.length && !shared) return target
  return `${'../'.repeat(from.length - shared) || './'}${to.slice(shared).join('/')}`
}

/** The files to choose from, with those of the same kind in the same pack first. */
export interface FileChoices {
  readonly search: FileSearch
  /** The folder of the pack for this kind of file, and how many files it has. */
  readonly folder: string
  readonly near: number
}

/** The folder of a pack has a manifest. */
function packOf(filePath: string, paths: ReadonlySet<string>): string {
  for (let folder = folderOf(filePath); folder; folder = folderOf(folder))
    if (paths.has(`${folder}/manifest.json`)) return folder
  return filePath.split('/')[0]!
}

export function fileChoices(filePath: string, paths: readonly string[]): FileChoices {
  const pack = `${packOf(filePath, new Set(paths))}/`
  const rest = filePath.startsWith(pack) ? filePath.slice(pack.length) : ''
  const folder = rest.includes('/') ? `${pack}${rest.split('/')[0]}/` : pack
  const near: string[] = []
  const inPack: string[] = []
  const others: string[] = []
  for (const path of paths) {
    if (path === filePath || !/\.jsonc?$/i.test(path)) continue
    if (path.startsWith(folder)) near.push(path)
    else (path.startsWith(pack) ? inPack : others).push(path)
  }
  const sorted = [near, inPack, others].flatMap(group => group.sort())
  return { search: createFileSearch(sorted), folder: folder.slice(0, -1), near: near.length }
}
