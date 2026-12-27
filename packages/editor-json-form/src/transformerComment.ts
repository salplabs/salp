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
}

export type TransformerEdit =
  | { kind: 'comment'; body: string }
  | { kind: 'add'; statement: TransformerStatementDraft }
  | { kind: 'set'; index: number; statement: TransformerStatementDraft }
  | { kind: 'remove'; index: number }

/** Values with structure characters are quoted; the parser strips the quotes. */
function formatArgument(value: string): string {
  return /^[^\s,()<>=@"']+$/.test(value) && !value.includes('*/') ? value : JSON.stringify(value)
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
  const literal = (value: string, kept: string | undefined) =>
    kept ?? (value === '' ? '' : formatArgument(value))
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

/** The reported offsets still describe `source` (it has not changed since). */
export function transformerCommentMatches(
  source: string,
  comment: TransformerCommentSource | null
): boolean {
  if (!comment) return !source.trimStart().startsWith('/*')
  if (!source.slice(comment.start).startsWith('/*') || !source.slice(0, comment.end).endsWith('*/'))
    return false
  return comment.statements.every(statement =>
    source.slice(statement.start, statement.end).startsWith(`@${statement.name}`)
  )
}

function lineStart(source: string, offset: number): number {
  return source.lastIndexOf('\n', offset - 1) + 1
}

/**
 * Apply an edit to the comment. Returns `null` when the offsets no longer
 * match the source (refresh the comment and try again).
 */
export function applyTransformerEdit(
  source: string,
  comment: TransformerCommentSource | null,
  edit: TransformerEdit
): string | null {
  if (!transformerCommentMatches(source, comment)) return null
  const splice = (start: number, end: number, text: string) =>
    `${source.slice(0, start)}${text}${source.slice(end)}`

  if (edit.kind === 'comment') {
    if (edit.body.includes('*/')) return null
    const text = edit.body.trim() ? `/*${edit.body}*/` : ''
    if (!comment) return text ? `${text}\n${source}` : source
    return splice(comment.start, comment.end, text)
  }

  if (edit.kind === 'add') {
    const text = formatTransformerStatement(edit.statement)
    if (text.includes('*/')) return null
    if (!comment) return `/* ${text} */\n${source}`
    const close = comment.end - 2
    const body = source.slice(comment.start, comment.end)
    if (body.includes('\n')) {
      // Block comments: a new ` * @name` line above the closing `*/`.
      const closeLine = lineStart(source, close)
      if (source.slice(closeLine, close).trim() === '') {
        const indent = source.slice(closeLine, close)
        return splice(closeLine, closeLine, `${indent}* ${text}\n`)
      }
    }
    const before = source.slice(0, close)
    // The text after a `salp-ignore` is its reason, so a statement needs its own line.
    const ignores = /^[\s/*]*salp-ignore/m.test(body)
    const space = ignores ? '\n' : /\s$/.test(before) ? '' : ' '
    return splice(close, close, `${space}${text} `)
  }

  if (!comment) return null
  const statement = comment.statements[edit.index]
  if (!statement) return null

  if (edit.kind === 'set') {
    const text = formatTransformerStatement(edit.statement, statement)
    return text.includes('*/') ? null : splice(statement.start, statement.end, text)
  }

  // Remove an empty directive-only comment, preserving any documentation.
  const remainder = comment
    ? source.slice(comment.start + 2, statement.start) +
      source.slice(statement.end, comment.end - 2)
    : ''
  if (comment.statements.length === 1 && /^[\s*]*$/.test(remainder)) {
    const after = source.slice(comment.end).match(/^[ \t]*\r?\n/)?.[0].length ?? 0
    return splice(comment.start, comment.end + after, '')
  }
  const start = lineStart(source, statement.start)
  const lineEnd = source.indexOf('\n', statement.end)
  const prefix = source.slice(start, statement.start)
  const suffix = source.slice(statement.end, lineEnd === -1 ? source.length : lineEnd)
  // A statement on its own ` * @name` line takes the line with it.
  if (/^\s*\*?\s*$/.test(prefix) && suffix.trim() === '' && lineEnd !== -1)
    return splice(start, lineEnd + 1, '')
  const trailing = source.slice(statement.end).match(/^[ \t]*/)?.[0].length ?? 0
  return splice(statement.start, statement.end + trailing, '')
}

/**
 * Structured controls know exactly what they wrote. Advance their source
 * ranges locally instead of waiting for a language-server round trip between
 * edits. Free-form comment edits still use the server parser.
 */
export function applyStructuredTransformerEdit(
  source: string,
  comment: TransformerCommentSource | null,
  edit: Exclude<TransformerEdit, { kind: 'comment' }>
): { source: string; comment: TransformerCommentSource | null } | null {
  const next = applyTransformerEdit(source, comment, edit)
  if (next === null) return null
  const delta = next.length - source.length
  if (edit.kind === 'add') {
    const text = formatTransformerStatement(edit.statement)
    const end = comment ? comment.end + delta : text.length + 6
    const start = next.lastIndexOf(text, end - 2)
    return {
      source: next,
      comment: {
        start: comment?.start ?? 0,
        end,
        statements: [
          ...(comment?.statements ?? []),
          {
            ...edit.statement,
            ...statementLiterals(edit.statement),
            start,
            end: start + text.length
          }
        ]
      }
    }
  }
  if (!comment) return null
  const end = comment.end + delta
  if (end < comment.start + 4 || next.slice(comment.start, comment.start + 2) !== '/*')
    return { source: next, comment: null }
  const statements = comment.statements.flatMap((statement, index) => {
    if (index === edit.index) {
      if (edit.kind === 'remove') return []
      return [
        {
          ...edit.statement,
          ...statementLiterals(edit.statement, statement),
          start: statement.start,
          end: statement.end + delta
        }
      ]
    }
    return [
      {
        ...statement,
        start: statement.start + (index > edit.index ? delta : 0),
        end: statement.end + (index > edit.index ? delta : 0)
      }
    ]
  })
  return { source: next, comment: { start: comment.start, end, statements } }
}
