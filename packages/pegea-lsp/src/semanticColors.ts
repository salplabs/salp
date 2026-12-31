import {
  MarkBuffer,
  MarkSet,
  TOKEN_ROLES,
  type EditorView,
  type Text,
  type TokenRole
} from '@salpland/pegea'
import type { ChangeRange } from '@salpland/pegea/document'
import { AfterPause } from './afterPause'
import { rangeOf } from './positions'
import type { LspConnection } from './connection'
import type { OpenDocument } from './documents'

/** Beyond this, colors that are out of sight are dropped. */
const MOST_COLORS = 10_000

/** Looks of the token types that a server can name. Types that are not here keep their color. */
const ROLES = new Map<string, TokenRole>([
  ['keyword', 'keyword'],
  ['namespace', 'name'],
  ['property', 'property'],
  ['function', 'function'],
  ['method', 'function'],
  ['variable', 'name'],
  ['parameter', 'name'],
  ['number', 'number'],
  ['string', 'string'],
  ['operator', 'operator'],
  ['comment', 'comment'],
  ['type', 'type'],
  ['class', 'type'],
  ['interface', 'type'],
  ['enumMember', 'constant']
])

/**
 * Letters, digits and the like that are typed at the end of a name belong to it, and get its color
 * before the server says so.
 */
class NameColors extends MarkSet {
  override apply(changes: readonly ChangeRange[], after?: Text): void {
    let shift = 0
    this.grows = changes.every(({ from, to, insert }) => {
      const start = from + shift
      shift += insert.length - (to - from)
      return /^[\w$\x80-\uffff]+$/.test(after!.slice(Math.max(0, start - 1), start + insert.length))
    })
    super.apply(changes)
  }
}

/** Asks for the colors of what is visible, and keeps those of what was. */
export class SemanticColors {
  readonly colors: MarkSet = new NameColors()
  readonly #roles: Uint8Array
  readonly #found = new MarkBuffer()
  readonly #refreshWindow: AfterPause<
    import('./protocol').Result<'textDocument/semanticTokens/range'>
  >
  readonly #hide: () => void

  constructor(
    view: EditorView,
    file: OpenDocument,
    connection: LspConnection,
    types: readonly string[]
  ) {
    this.#roles = Uint8Array.from(types, type => TOKEN_ROLES.indexOf(ROLES.get(type) ?? 'plain'))
    this.#hide = view.showColors(this.colors)
    this.#refreshWindow = new AfterPause(
      file,
      150,
      (text, from, to) =>
        connection.request('textDocument/semanticTokens/range', {
          textDocument: { uri: file.uri },
          range: rangeOf(text, from, to)
        }),
      (text, answer, from, to, first) => {
        const colors = this.colors
        const found = this.#found
        found.clear()
        if (answer?.data) this.#decode(text, answer.data, found)
        // The windows of one request belong together, so only the first makes room.
        if (first && colors.length + found.length >= MOST_COLORS) colors.clear()
        colors.replace(from, to + 1, found)
      },
      view
    )
  }
  refresh(): void {
    this.#refreshWindow.schedule(0)
  }
  dispose(): void {
    this.#refreshWindow.dispose()
    this.#hide()
  }

  #decode(text: Text, data: ArrayLike<number>, found: MarkBuffer): void {
    const roles = this.#roles
    let line = 0
    let start = 0
    let end = text.lineEnd(0)
    let character = 0
    for (let at = 0; at + 4 < data.length; at += 5) {
      const lines = data[at]!
      if (lines) {
        line += lines
        if (line >= text.lines) return
        start = lines === 1 ? end + 1 : text.lineStart(line)
        end = text.lineEnd(line)
        character = 0
      }
      character += data[at + 1]!
      const role = roles[data[at + 3]!]
      const from = start + character
      const to = from + data[at + 2]!
      if (role && to > from && to <= end) found.push(from, to, role)
    }
  }
}
