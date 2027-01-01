/**
 * Edits to a file's top-level transformer comment (`/* @import(./base.json) *\/`).
 *
 * The language server parses the comment and reports each statement's
 * offsets (`jsonTransformers` query); this module only writes statements back
 * as text at those offsets, keeping the rest of the comment and the file as
 * they are.
 */

/** One statement as the language server reports it (UTF-16 offsets). */
export type TransformerStatementSource = {
  name: string
  arguments: string[]
  options: Record<string, string>
  /** `arguments` and `options` as the source writes them, such as `"42"`. */
  argumentLiterals: string[]
  optionLiterals: Record<string, string>
  start: number
  end: number
}

export type TransformerCommentSource = {
  start: number
  end: number
  statements: TransformerStatementSource[]
}

export type TransformerStatementDraft = {
  name: string
  arguments: string[]
  options: Record<string, string>
  /** The values that are names. One like `42` or `true` is quoted to stay a text. */
  names?: readonly string[]
}

export type TransformerEdit =
  | { kind: 'add'; statement: TransformerStatementDraft }
  | { kind: 'set'; index: number; statement: TransformerStatementDraft }
  | { kind: 'remove'; index: number }

/** Values with structure characters are quoted; the parser strips the quotes. */
function formatArgument(value: string): string {
  return /^[^\s,()<>=@"']+$/.test(value) && !value.includes('*/') ? value : JSON.stringify(value)
}

function formatName(name: string): string {
  const isOther = /^(true|false|null)$/.test(name) || Number.isFinite(Number(name))
  return isOther ? JSON.stringify(name) : formatArgument(name)
}

type Literals = Pick<TransformerStatementSource, 'argumentLiterals' | 'optionLiterals'>

/**
 * How to write a statement's values. One that `previous` has too keeps its
 * literal, as `"42"` and `42` are the same value here but not to the
 * transformer. An empty literal isn't written.
 */
function statementLiterals(
  statement: TransformerStatementDraft,
  previous?: TransformerStatementSource
): Literals {
  const literal = (value: string, kept: string | undefined) => {
    if (value === '') return kept ?? ''
    if (statement.names?.includes(value) && !/^["']/.test(kept ?? '')) return formatName(value)
    return kept ?? formatArgument(value)
  }
  return {
    argumentLiterals: statement.arguments.map((value, index) => {
      // Removing an argument moves the ones after it.
      const at =
        previous?.arguments[index] === value ? index : (previous?.arguments.indexOf(value) ?? -1)
      return literal(value, previous?.argumentLiterals[at])
    }),
    optionLiterals: Object.fromEntries(
      Object.entries(statement.options).map(([name, value]) => [
        name,
        literal(
          value,
          previous?.options[name] === value ? previous.optionLiterals[name] : undefined
        )
      ])
    )
  }
}

export function formatTransformerStatement(
  statement: TransformerStatementDraft,
  previous?: TransformerStatementSource
): string {
  const { argumentLiterals, optionLiterals } = statementLiterals(statement, previous)
  const options = Object.entries(optionLiterals)
    .filter(([, literal]) => literal !== '')
    .map(([name, literal]) => `${name}=${literal}`)
  const args = argumentLiterals.filter(literal => literal !== '')
  return `@${statement.name}${options.length ? `<${options.join(', ')}>` : ''}${args.length ? `(${args.join(', ')})` : ''}`
}

/** A text read in small slices: either a string or an editor's rope. */
export type TransformerSource = {
  readonly length: number
  slice(from: number, to?: number): string
}

/** One local replacement for a transformer comment edit, and where everything is after it. */
export type TransformerTextChange = {
  readonly from: number
  readonly to: number
  readonly insert: string
  readonly comment: TransformerCommentSource | null
}

/** Find the first non-whitespace position without slicing the whole document. */
function firstNonSpace(source: TransformerSource): number {
  let at = 0
  while (at < source.length) {
    const chunk = source.slice(at, Math.min(source.length, at + 256))
    const match = /\S/.exec(chunk)
    if (match) return at + match.index
    at += chunk.length
  }
  return source.length
}

/** The reported offsets still describe `source` (it has not changed since). */
function transformerCommentMatches(
  source: TransformerSource,
  comment: TransformerCommentSource | null
): boolean {
  if (!comment) {
    const at = firstNonSpace(source)
    return source.slice(at, at + 2) !== '/*'
  }
  if (comment.start < 0 || comment.end > source.length || comment.end < comment.start + 4)
    return false
  const block = source.slice(comment.start, comment.end)
  if (!block.startsWith('/*') || !block.endsWith('*/')) return false
  return comment.statements.every(({ name, start, end }) => {
    if (start < comment.start || end > comment.end) return false
    return block.slice(start - comment.start, end - comment.start).startsWith(`@${name}`)
  })
}

function lineStartOf(source: TransformerSource, offset: number): number {
  let end = offset
  while (end > 0) {
    const from = Math.max(0, end - 256)
    const nl = source.slice(from, end).lastIndexOf('\n')
    if (nl >= 0) return from + nl + 1
    end = from
  }
  return 0
}

function lineEndOf(source: TransformerSource, offset: number): number {
  let at = offset
  while (at < source.length) {
    const chunk = source.slice(at, Math.min(source.length, at + 256))
    const nl = chunk.indexOf('\n')
    if (nl >= 0) return at + nl
    at += chunk.length
  }
  return -1
}

/**
 * Plan a local replacement for a transformer edit without flattening the whole document.
 * Returns `null` when the offsets no longer match the source.
 */
export function planTransformerEdit(
  source: TransformerSource,
  comment: TransformerCommentSource | null,
  edit: TransformerEdit
): TransformerTextChange | null {
  if (!transformerCommentMatches(source, comment)) return null

  if (edit.kind === 'add') {
    const text = formatTransformerStatement(edit.statement)
    if (text.includes('*/')) return null
    const added = { ...edit.statement, ...statementLiterals(edit.statement) }
    if (!comment) {
      const insert = `/* ${text} */\n`
      return {
        from: 0,
        to: 0,
        insert,
        comment: {
          start: 0,
          end: insert.length - 1,
          statements: [{ ...added, start: 3, end: 3 + text.length }]
        }
      }
    }
    const close = comment.end - 2
    const body = source.slice(comment.start, comment.end)
    let from = close
    let insert: string
    let statementStart: number
    const closeLine = body.includes('\n') ? lineStartOf(source, close) : -1
    const indent = closeLine >= 0 ? source.slice(closeLine, close) : ''
    if (closeLine >= 0 && !indent.trim()) {
      from = closeLine
      insert = `${indent}* ${text}\n`
      statementStart = closeLine + indent.length + 2
    } else {
      const before = source.slice(Math.max(0, close - 1), close)
      const ignores = /^[\s/*]*salp-ignore/m.test(body)
      const space = ignores ? '\n' : /\s$/.test(before) ? '' : ' '
      insert = `${space}${text} `
      statementStart = close + space.length
    }
    return {
      from,
      to: from,
      insert,
      comment: {
        start: comment.start,
        end: comment.end + insert.length,
        statements: [
          ...comment.statements,
          { ...added, start: statementStart, end: statementStart + text.length }
        ]
      }
    }
  }

  if (!comment) return null
  const statement = comment.statements[edit.index]
  if (!statement) return null

  if (edit.kind === 'set') {
    const insert = formatTransformerStatement(edit.statement, statement)
    if (insert.includes('*/')) return null
    const { start } = statement
    const delta = insert.length - (statement.end - start)
    const written = {
      ...edit.statement,
      ...statementLiterals(edit.statement, statement),
      start,
      end: statement.end + delta
    }
    const statements = comment.statements.map((entry, index) =>
      index < edit.index
        ? entry
        : index === edit.index
          ? written
          : { ...entry, start: entry.start + delta, end: entry.end + delta }
    )
    return {
      from: start,
      to: statement.end,
      insert,
      comment: { start: comment.start, end: comment.end + delta, statements }
    }
  }

  // Remove an empty directive-only comment, preserving any documentation.
  const remainder =
    source.slice(comment.start + 2, statement.start) + source.slice(statement.end, comment.end - 2)
  if (comment.statements.length === 1 && /^[\s*]*$/.test(remainder)) {
    const afterEnd = lineEndOf(source, comment.end)
    const afterChunk = source.slice(
      comment.end,
      afterEnd === -1 ? Math.min(source.length, comment.end + 64) : afterEnd + 1
    )
    const after = afterChunk.match(/^[ \t]*\r?\n/)?.[0].length ?? 0
    return { from: comment.start, to: comment.end + after, insert: '', comment: null }
  }
  const start = lineStartOf(source, statement.start)
  const lineEnd = lineEndOf(source, statement.end)
  const prefix = source.slice(start, statement.start)
  const suffix = source.slice(statement.end, lineEnd === -1 ? source.length : lineEnd)
  let from: number
  let to: number
  // A statement on its own ` * @name` line takes the line with it.
  if (/^\s*\*?\s*$/.test(prefix) && suffix.trim() === '' && lineEnd !== -1) {
    from = start
    to = lineEnd + 1
  } else {
    const trailingChunk = source.slice(
      statement.end,
      lineEnd === -1 ? Math.min(source.length, statement.end + 64) : lineEnd
    )
    const trailing = trailingChunk.match(/^[ \t]*/)?.[0].length ?? 0
    from = statement.start
    to = statement.end + trailing
  }
  const delta = -(to - from)
  const end = comment.end + delta
  const statements = comment.statements
    .map((entry, index) => ({
      ...entry,
      start: entry.start + (index > edit.index ? delta : 0),
      end: entry.end + (index >= edit.index ? delta : 0)
    }))
    .filter((_, index) => index !== edit.index)
  return {
    from,
    to,
    insert: '',
    comment: end < comment.start + 4 ? null : { start: comment.start, end, statements }
  }
}

const QUOTED = String.raw`"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'`
/** Something other than spaces, up to one of the characters that end it. An `@` ends everything. */
const until = (ends: string) =>
  String.raw`\s*(?:${QUOTED}|[^\s${ends}@"'])(?:${QUOTED}|[^${ends}@"'])*`
const ARGUMENT = until(',)')
const OPTION = `(?:${until(',=>')}=${until(',=>')}|\\s*)`
/**
 * A whole statement. One that a build can't read isn't, so that the user sees what is wrong with
 * it, and neither is an `@` within a word.
 */
const STATEMENT = new RegExp(
  String.raw`(?<![^\s*)>])@[^\s@<>(),*]+` +
    String.raw`(?:[^\S\n]*<${OPTION}(?:,${OPTION})*>)?` +
    // Without a list behind it, a name is alone until the next statement or the end of the line.
    String.raw`(?:[^\S\n]*\((?:${ARGUMENT}(?:,${ARGUMENT})*,?)?\s*\)|(?<=>)(?!\s*\()|(?=[^\S\n]*(?:\n|@|\*/)))`,
  'g'
)
const hasWords = (line: string) => /[^\s/*]/.test(line)

/**
 * The lines of a comment without its statements, or null if it has none. No lines are left when
 * nobody wrote anything else into it.
 */
export function notesIn(comment: string): string[] | null {
  // What follows a `salp-ignore` is its reason, whatever that mentions, up to a line with an `@`.
  const isIgnore = comment.includes('salp-ignore')
  // Marks where one was, to tell its lines from those that were empty before.
  const GONE = '\0'
  const rest = comment.replace(STATEMENT, (statement, at: number) => {
    const line = comment.slice(comment.lastIndexOf('\n', at) + 1, at)
    return isIgnore && hasWords(line) ? statement : GONE
  })
  if (!rest.includes(GONE)) return null
  if (!hasWords(rest.replaceAll(GONE, ''))) return []
  const lines = rest.split('\n')
  const last = lines.length - 1
  const kept = lines.filter(
    (line, at) =>
      at === 0 || at === last || !line.includes(GONE) || hasWords(line.replaceAll(GONE, ''))
  )
  // An empty line between the notes and the statements has nothing to separate any more.
  while (kept.length > 2 && !hasWords(kept.at(-2)!)) kept.splice(-2, 1)
  while (kept.length > 2 && !hasWords(kept[1]!)) kept.splice(1, 1)
  return kept.map(line => line.replaceAll(new RegExp(` ?${GONE}`, 'g'), '').trim())
}
