import type {
  TransformerEdit,
  TransformerIssue,
  TransformerStatementDraft
} from '@salplabs/editor-json-form'
import type { TransformerStatementInfo } from '@salplabs/ide-runtime/protocol'
import { NONE, OBJECT, type Tape } from '@salplabs/json-source/tape'
import { createFileSearch, type FileSearch } from '~/shell/commandBar/fileSearch'
import { parentPath } from '~/workbench/explorer/fileTree'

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
}

/** The settings of a statement. */
export interface CombinedSettings {
  /** Whose value counts where both files have one. */
  readonly winner: 'this' | 'other'
  readonly replacesLists: boolean
  /** The other files themselves don't get into the build. */
  readonly isLeftOut: boolean
}

/**
 * The files of one statement. They share its settings: a build merges them with each other before
 * this file, so the same files in statements of their own could give another result.
 */
export interface CombinedGroup extends CombinedSettings {
  readonly statement: number
  readonly files: readonly CombinedFile[]
}

const draftOf = ({
  name,
  arguments: files,
  options
}: TransformerStatementInfo): TransformerStatementDraft => ({
  name,
  arguments: [...files],
  options: { ...options }
})

export function combinedGroups(statements: Statements): CombinedGroup[] {
  return statements.flatMap(({ name, arguments: paths, options }, statement) => {
    if (name !== 'import' && name !== 'extend') return []
    return {
      statement,
      files: (paths.length ? paths : ['']).map((path, argument) => ({ statement, argument, path })),
      winner: name === 'extend' ? 'this' : 'other',
      replacesLists: options.array === 'replace',
      isLeftOut: options.omit === 'true'
    }
  })
}

const withOption = (options: Record<string, string>, name: string, value: string | null) => {
  const { [name]: _, ...others } = options
  return value === null ? others : { ...options, [name]: value }
}

export function changeCombined(
  statements: Statements,
  index: number,
  { winner, replacesLists, isLeftOut }: Partial<CombinedSettings>
): TransformerEdit {
  const statement = draftOf(statements[index]!)
  let { name, options } = statement
  if (winner) name = winner === 'this' ? 'extend' : 'import'
  if (replacesLists !== undefined)
    options = withOption(options, 'array', replacesLists ? 'replace' : null)
  if (isLeftOut !== undefined) options = withOption(options, 'omit', isLeftOut ? 'true' : null)
  return { kind: 'set', index, statement: { ...statement, name, options } }
}

export function replaceCombinedFile(
  statements: Statements,
  { statement: index, argument }: CombinedFile,
  path: string
): TransformerEdit {
  const statement = draftOf(statements[index]!)
  const files = [...statement.arguments]
  files[argument] = path
  return { kind: 'set', index, statement: { ...statement, arguments: files } }
}

export function removeCombinedFile(
  statements: Statements,
  { statement: index, argument }: CombinedFile
): TransformerEdit {
  const statement = draftOf(statements[index]!)
  const files = statement.arguments.filter((_, at) => at !== argument)
  if (!files.length) return { kind: 'remove', index }
  return { kind: 'set', index, statement: { ...statement, arguments: files } }
}

/** A new file is most often a template, whose values this one may change. */
export const addCombinedFile = (path: string): TransformerEdit => ({
  kind: 'add',
  statement: { name: 'extend', arguments: [path], options: {} }
})

const eventsOf = ({ arguments: names, options: { id } }: TransformerStatementInfo) =>
  id && !names.includes(id) ? [...names, id] : names

const debugStatements = (statements: Statements) =>
  statements.flatMap((statement, index) =>
    statement.name === 'debug' ? { statement, index, events: eventsOf(statement) } : []
  )

/** The events with debug messages, whichever statement names them. None means every event. */
export function debugEvents(statements: Statements): string[] {
  const all = debugStatements(statements).map(({ events }) => events)
  return all.some(events => !events.length) ? [] : [...new Set(all.flat())]
}

/** The edits that leave messages for these events only, or for every event if there are none. */
export function changeDebugEvents(
  statements: Statements,
  events: readonly string[]
): TransformerEdit[] {
  const debug = debugStatements(statements)
  const added = events.filter(event => !debug.some(({ events: own }) => own.includes(event)))
  const edits = debug.map(({ statement, index, events: own }, at): TransformerEdit => {
    const next = own.filter(event => events.includes(event))
    if (at === 0) next.push(...added)
    // Without a name it would be for every event.
    if (!next.length && (events.length || at > 0)) return { kind: 'remove', index }
    const { name, options } = draftOf(statement)
    // The option names one more event, so it goes when that event does.
    const { id } = options
    const keepsId = !!id && next.includes(id)
    return {
      kind: 'set',
      index,
      statement: {
        name,
        arguments: keepsId ? next.filter(event => event !== id) : next,
        options: keepsId ? options : withOption(options, 'id', null),
        names: next
      }
    }
  })
  // From the last to the first, so that no edit moves a statement that is still to be changed.
  return edits.reverse()
}

/** An animation or controller uses only the id option. Arguments only filter events. */
export function changeDebugId(
  statements: Statements,
  index: number,
  id: string | null
): TransformerEdit {
  const statement = draftOf(statements[index]!)
  statement.options = withOption(statement.options, 'id', id)
  if (id !== null) statement.names = [id]
  return { kind: 'set', index, statement }
}

export interface DebugTargets {
  readonly kind: 'events' | 'animations' | 'animation_controllers'
  readonly names: readonly string[]
}

export function debugTargets(tape: Tape): DebugTargets | null {
  if (!tape.count || tape.kind(0) !== OBJECT) return null
  const namesOf = (entry: number) => {
    const names: string[] = []
    if (entry === NONE || tape.kind(entry) !== OBJECT) return names
    const end = tape.after(entry)
    for (let at = entry + 1; at < end; at = tape.after(at)) names.push(tape.keyText(at))
    return names
  }
  const animations = tape.named(0, 'animations')
  const controllers = tape.named(0, 'animation_controllers')
  if (animations !== NONE || controllers !== NONE)
    return {
      kind: animations === NONE ? 'animation_controllers' : 'animations',
      names: [...namesOf(animations), ...namesOf(controllers)]
    }
  for (const name of ['minecraft:entity', 'minecraft:item', 'minecraft:block']) {
    const owner = tape.named(0, name)
    if (owner !== NONE) return { kind: 'events', names: namesOf(tape.named(owner, 'events')) }
  }
  return null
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

/** Where a path in the comment of a file leads, or null if that is outside of the project. */
export function resolvePath(filePath: string, path: string): string | null {
  if (!/^\.\.?\//.test(path)) return /^([a-z]:|\/|$)/i.test(path) ? null : path
  const parts = parentPath(filePath).split('/').filter(Boolean)
  for (const part of path.split('/')) {
    if (part === '.' || !part) continue
    if (part !== '..') parts.push(part)
    else if (parts.pop() === undefined) return null
  }
  return parts.join('/')
}

/** How a file names another one: from its own folder, or from the project for another pack. */
export function pathFrom(filePath: string, target: string): string {
  const from = parentPath(filePath).split('/').filter(Boolean)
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
  for (let folder = parentPath(filePath); folder; folder = parentPath(folder))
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
