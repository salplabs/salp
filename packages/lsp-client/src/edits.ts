import { mainRange, rangeFrom, rangeTo, type Changes, type EditorView } from '@salpland/code-editor'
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
      const to = file.offsetAt(about, range.end, from === offsetOf(about.text, range.end) ? 1 : -1)
      return { from, to: Math.max(from, to), insert: text.create(newText) }
    })
    .toSorted((a, b) => a.from - b.from || a.to - b.to)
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
    const { file, connection, textDocument } = this
    const about = file.snapshot()
    const options = { tabSize: view.tabSize, insertSpaces: view.indentUnit !== '\t' }
    const main = mainRange(view.model.selection)
    const answer = await (
      onlySelection
        ? connection.request('textDocument/rangeFormatting', {
            textDocument,
            options,
            range: rangeOf(about.text, rangeFrom(main), rangeTo(main))
          })
        : connection.request('textDocument/formatting', { textDocument, options })
    ).orNull()
    // What the user typed meanwhile is worth more than the format.
    if (!answer?.length || file.document.version !== about.version) return false
    const changes = changesFrom(file, about, answer)
    if (!changes) return false
    const { selection } = view.model
    const keep = (position: number) => positionAfterFormat(position, changes)
    return view.model.edit({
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
    const answer = await this.connection.request('textDocument/prepareRename', {
      textDocument: this.textDocument,
      position: positionOf(text, position)
    }).answer
    if (!answer || 'defaultBehavior' in answer) return null
    const range = 'range' in answer ? answer.range : answer
    const from = offsetOf(text, range.start)
    const to = offsetOf(text, range.end)
    return { from, to, name: 'placeholder' in answer ? answer.placeholder : text.slice(from, to) }
  }

  rename(position: number, newName: string): Promise<lsp.WorkspaceEdit | null> {
    return this.connection.request('textDocument/rename', {
      textDocument: this.textDocument,
      position: positionOf(this.file.document.text, position),
      newName
    }).answer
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
