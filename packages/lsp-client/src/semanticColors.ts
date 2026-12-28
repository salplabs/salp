import {
  MarkBuffer,
  MarkSet,
  mapPosition,
  TOKEN_ROLES,
  type EditorView,
  type Text,
  type TokenRole,
  type Update
} from '@salpland/pegea'
import type { Call, LspConnection } from './connection'
import type { OpenDocument } from './documents'

/** Lines above and below the visible ones that get their colors along with them. */
const LINES_AROUND = 60
/** While the user types, colors move with the text. The server is only asked after a pause. */
const DELAY_AFTER_EDIT = 150
const DELAY_AFTER_SCROLL = 40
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

/** Asks for the colors of what is visible, and keeps those of what was. */
export class SemanticColors {
  readonly colors = new MarkSet()
  private readonly roles: Int32Array
  private readonly found = new MarkBuffer()
  /** The part of the text that has colors. */
  private from = 0
  private to = 0
  private isStale = true
  private call: Call<'textDocument/semanticTokens/range'> | null = null
  /** Whether the last request got no answer. */
  private hasFailed = false
  private timer: ReturnType<typeof setTimeout> | undefined
  private readonly cleanups: (() => void)[]

  constructor(
    private readonly view: EditorView,
    private readonly file: OpenDocument,
    private readonly connection: LspConnection,
    types: readonly string[]
  ) {
    this.roles = Int32Array.from(types, type => TOKEN_ROLES.indexOf(ROLES.get(type) ?? 'plain'))
    this.cleanups = [
      view.showColors(this.colors),
      view.model.subscribe(this.updated),
      view.onRendered(this.rendered)
    ]
    this.schedule(0)
  }

  /** Asks again, because the server knows more than before. */
  refresh(): void {
    this.isStale = true
    this.schedule(0)
  }

  dispose(): void {
    clearTimeout(this.timer)
    this.call?.cancel()
    this.call = null
    for (const cleanup of this.cleanups) cleanup()
  }

  private readonly updated = ({ changes }: Update): void => {
    if (!changes.length) return
    this.from = mapPosition(this.from, changes, -1)
    this.to = mapPosition(this.to, changes, 1)
    this.isStale = true
    this.call?.cancel()
    clearTimeout(this.timer)
    this.timer = undefined
    this.schedule(DELAY_AFTER_EDIT)
  }

  private readonly rendered = (): void => {
    if (this.timer !== undefined || this.call || this.isStale) return
    const { from, to } = this.view.visibleRange
    if (from < this.from || to > this.to) this.schedule(DELAY_AFTER_SCROLL)
  }

  private schedule(delay: number): void {
    this.timer ??= setTimeout(this.ask, delay)
  }

  private readonly ask = async (): Promise<void> => {
    this.timer = undefined
    const { text, version } = this.file.document
    const visible = this.view.visibleRange
    const first = Math.max(0, text.lineAt(visible.from) - LINES_AROUND)
    const last = Math.min(text.lines - 1, text.lineAt(visible.to) + LINES_AROUND)
    this.call?.cancel()
    const call = this.connection.request('textDocument/semanticTokens/range', {
      textDocument: { uri: this.file.uri },
      range: {
        start: { line: first, character: 0 },
        end: { line: last, character: text.lineEnd(last) - text.lineStart(last) }
      }
    })
    this.call = call
    const answer = await call.orUndefined()
    if (this.call !== call) return
    this.call = null
    // After an edit, the next request is already waiting.
    if (this.file.document.version !== version) return
    const failedBefore = this.hasFailed
    this.hasFailed = answer === undefined
    // Nothing else would ask for the same colors again.
    if (this.hasFailed && !failedBefore) this.schedule(DELAY_AFTER_EDIT)
    if (!answer) return
    this.show(text, answer.data, text.lineStart(first), text.lineEnd(last))
    this.rendered()
  }

  private show(text: Text, data: readonly number[], from: number, to: number): void {
    const { colors, found } = this
    this.decode(text, data)
    const touches = from <= this.to && to >= this.from
    if (touches && !this.isStale && colors.length + found.length < MOST_COLORS) {
      this.from = Math.min(from, this.from)
      this.to = Math.max(to, this.to)
    } else {
      // Marks elsewhere stay until they come into view, unless they are too many.
      if (colors.length + found.length >= MOST_COLORS) colors.clear()
      this.from = from
      this.to = to
    }
    this.isStale = false
    colors.replace(from, to + 1, found)
  }

  private decode(text: Text, data: readonly number[]): void {
    const { found, roles } = this
    found.clear()
    let line = 0
    let start = text.lineStart(0)
    let end = text.lineEnd(0)
    let character = 0
    for (let at = 0; at + 4 < data.length; at += 5) {
      const lines = data[at]!
      if (lines) {
        line += lines
        if (line >= text.lines) return
        start = text.lineStart(line)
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
