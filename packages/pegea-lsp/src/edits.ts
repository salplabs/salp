import {
  changesTo,
  mainRange,
  rangeFrom,
  rangeTo,
  wordAt,
  type Change,
  type Changes,
  type EditorView,
  type Text
} from '@salpland/pegea'
import type * as lsp from 'vscode-languageserver-protocol'
import type { LspConnection } from './connection'
import type { FileDiagnostics } from './diagnostics'
import type { OpenDocument, Snapshot } from './documents'
import { offsetOf, positionOf, rangeOf } from './positions'

/** Turns edits for a text into changes of the current one, or null if they do not fit any more. */
export function changesFrom(
  file: OpenDocument,
  about: Snapshot,
  edits: readonly lsp.TextEdit[]
): Changes | null {
  if (!file.canCatchUp(about.version)) return null
  const { text } = file.document
  return edits
    .map(({ range, newText }) => {
      const from = file.offsetAt(about, range.start, 1)
      // What was typed right behind a range is not a part of it.
      const isEmpty = offsetOf(about.text, range.start) === offsetOf(about.text, range.end)
      const to = file.offsetAt(about, range.end, isEmpty ? 1 : -1)
      return { from, to: Math.max(from, to), insert: text.create(newText) }
    })
    .toSorted((a, b) => a.from - b.from || a.to - b.to)
}

export type FormatOptions = Pick<lsp.FormattingOptions, 'tabSize' | 'insertSpaces'>

/** What formatting a file or a part of it changes, or null if there is nothing to do. */
export async function requestFormat(
  connection: LspConnection,
  file: OpenDocument,
  options: FormatOptions,
  range?: lsp.Range
): Promise<Changes | null> {
  const textDocument = { uri: file.uri }
  const about = file.snapshot()
  const answer = await (
    range
      ? connection.request('textDocument/rangeFormatting', { textDocument, options, range })
      : connection.request('textDocument/formatting', { textDocument, options })
  ).orUndefined()
  // What the user typed meanwhile is worth more than the format.
  if (!answer?.length || file.document.version !== about.version) return null
  const changes = changesFrom(file, about, answer)
  const isLarge = changes?.some(({ from, to, insert }) => to > from && insert.length > 1)
  return isLarge ? changes!.flatMap(change => whitespaceChanges(about.text, change)) : changes
}

/**
 * Formatters usually answer with all of the text. Only the white space between words is different,
 * and changing no more than that keeps carets, folds and problems where they are.
 */
export function whitespaceChanges(text: Text, change: Change): Change[] {
  const { from, to } = change
  const before = text.slice(from, to)
  const after = change.insert.toString()
  const changes: Change[] = []
  let beforeEnd = 0
  let afterEnd = 0
  for (;;) {
    const beforeStart = skipWhitespace(before, beforeEnd)
    const afterStart = skipWhitespace(after, afterEnd)
    const isDone = beforeStart === before.length
    if (
      isDone !== (afterStart === after.length) ||
      (!isDone && before.charCodeAt(beforeStart) !== after.charCodeAt(afterStart))
    )
      // Characters changed as well, so this replaces everything between what stays the same.
      return [...changesTo(text, text.slice(0, from) + after + text.slice(to, text.length))]
    if (!isSameSpan(before, beforeEnd, beforeStart, after, afterEnd, afterStart))
      changes.push({
        from: from + beforeEnd,
        to: from + beforeStart,
        insert: text.create(after.slice(afterEnd, afterStart))
      })
    if (isDone) return changes
    beforeEnd = beforeStart + 1
    afterEnd = afterStart + 1
  }
}

function skipWhitespace(text: string, offset: number): number {
  for (; offset < text.length; offset++) {
    const code = text.charCodeAt(offset)
    if (code !== 32 && !(code >= 9 && code <= 13)) break
  }
  return offset
}

function isSameSpan(
  a: string,
  from: number,
  to: number,
  b: string,
  fromInB: number,
  toInB: number
): boolean {
  if (to - from !== toInB - fromInB) return false
  while (from < to) if (a.charCodeAt(from++) !== b.charCodeAt(fromInB++)) return false
  return true
}

export interface Rename {
  readonly from: number
  readonly to: number
  readonly name: string
}

/** What the user can ask the server to do with a file. */
export class FileCommands {
  constructor(
    private readonly file: OpenDocument,
    private readonly connection: LspConnection,
    private readonly diagnostics: FileDiagnostics
  ) {}

  private get textDocument(): lsp.TextDocumentIdentifier {
    return { uri: this.file.uri }
  }

  /** Formats the file or the selected part. Returns false if nothing was done. */
  async format(view: EditorView, onlySelection: boolean): Promise<boolean> {
    const { file, connection } = this
    // The view may show another document once the server has answered.
    const { model } = view
    const main = mainRange(model.selection)
    const changes = await requestFormat(
      connection,
      file,
      { tabSize: view.tabSize, insertSpaces: view.indentUnit !== '\t' },
      onlySelection ? rangeOf(file.document.text, rangeFrom(main), rangeTo(main)) : undefined
    )
    if (!changes) return false
    const { selection } = model
    const keep = (position: number) => positionAfterFormat(position, changes)
    return model.edit({
      changes,
      selection: {
        ranges: selection.ranges.map(({ anchor, head }) => ({
          anchor: keep(anchor),
          head: keep(head)
        })),
        main: selection.main
      }
    })
  }

  /** The name at a position, if it can have another one. */
  async prepareRename(position: number): Promise<Rename | null> {
    const { text } = this.file.document
    const provider = this.connection.capabilities?.renameProvider
    if (!provider) return null
    if (typeof provider !== 'object' || !provider.prepareProvider) return nameAt(text, position)
    const answer = await this.connection.request('textDocument/prepareRename', {
      textDocument: this.textDocument,
      position: positionOf(text, position)
    }).answer
    if (!answer) return null
    if ('defaultBehavior' in answer) return nameAt(text, position)
    const range = 'range' in answer ? answer.range : answer
    const from = offsetOf(text, range.start)
    const to = offsetOf(text, range.end)
    return { from, to, name: 'placeholder' in answer ? answer.placeholder : text.slice(from, to) }
  }

  references(position: number): Promise<lsp.Location[] | null> {
    return this.connection.request('textDocument/references', {
      textDocument: this.textDocument,
      position: positionOf(this.file.document.text, position),
      context: { includeDeclaration: true }
    }).answer
  }

  codeActions(from: number, to: number): Promise<(lsp.CodeAction | lsp.Command)[] | null> {
    return this.connection.request('textDocument/codeAction', {
      textDocument: this.textDocument,
      range: rangeOf(this.file.document.text, from, to),
      context: { diagnostics: this.diagnostics.forServer(from, to) }
    }).answer
  }
}

function nameAt(text: Text, position: number): Rename | null {
  const word = wordAt(text, position)
  const from = rangeFrom(word)
  const to = rangeTo(word)
  const name = text.slice(from, to)
  return /[\p{L}\p{N}_]/u.test(name) ? { from, to, name } : null
}

/** A caret in white space that is replaced stays behind the character that it was behind. */
function positionAfterFormat(position: number, changes: Changes): number {
  let shift = 0
  for (const { from, to, insert } of changes) {
    if (from > position) break
    if (position <= to && to > from) return from + shift + Math.min(position - from, insert.length)
    shift += insert.length - (to - from)
  }
  return position + shift
}
